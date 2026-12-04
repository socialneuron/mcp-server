vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return { ...actual, open: vi.fn(actual.open) };
});
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { registerMediaTools } from './media.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { wrapToolWithScanner } from '../lib/register-tools.js';
import * as supabase from '../lib/supabase.js';
import * as verifiedMediaReferences from '../lib/verified-media-reference.js';

// Stub SSRF so upload_media URL-mode tests don't hit real DNS for fictional hosts.
vi.mock('../lib/ssrf.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/ssrf.js')>('../lib/ssrf.js');
  return {
    ...actual,
    validateUrlForSSRF: vi.fn(async (url: string) => {
      try {
        const u = new URL(url);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') {
          return { isValid: false, error: `Invalid protocol: ${u.protocol}` };
        }
        if (u.username || u.password) {
          return { isValid: false, error: 'URL contains credentials' };
        }
        if (
          /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(u.hostname) ||
          u.hostname === 'localhost'
        ) {
          return { isValid: false, error: `Private/metadata IP: ${u.hostname}` };
        }
        return { isValid: true, sanitizedUrl: url, resolvedIP: '203.0.113.1' };
      } catch {
        return { isValid: false, error: 'Invalid URL' };
      }
    }),
  };
});

const mockCallEdge = vi.mocked(callEdgeFunction);
const getVerifiedMediaCallerSpy = vi.spyOn(supabase, 'getVerifiedMediaCaller');
const registerVerifiedMediaReferenceSpy = vi.spyOn(
  verifiedMediaReferences,
  'registerVerifiedMediaReference'
);

const VERIFIED_USER_ID = '00000000-0000-4000-8000-000000000001';
const VERIFIED_PROJECT_ID = '00000000-0000-4000-8000-000000000002';
const VERIFIED_ORG_ID = '00000000-0000-4000-8000-000000000003';

function makeVerifiedSignerData(filename: string) {
  const issuedAtMs = Math.floor(Date.now() / 1000) * 1000;
  const issuedAt = new Date(issuedAtMs);
  const amzDate = `${issuedAt.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
  const dateFolder = issuedAt.toISOString().slice(0, 10);
  const key =
    `org_${VERIFIED_ORG_ID}/user_${VERIFIED_USER_ID}/project_${VERIFIED_PROJECT_ID}` +
    `/images/${dateFolder}/${filename}`;
  const credentialId = 'AKIA' + 'Z'.repeat(16);
  const credential = `${credentialId}%2F${amzDate.slice(0, 8)}%2Fauto%2Fs3%2Faws4_request`;
  return {
    success: true,
    url:
      `https://r2.example.invalid/media-bucket/${key}` +
      `?X-Amz-Algorithm=AWS4-HMAC-SHA256` +
      `&X-Amz-Credential=${credential}` +
      `&X-Amz-Date=${amzDate}` +
      `&X-Amz-Expires=3600` +
      `&X-Amz-SignedHeaders=host` +
      `&X-Amz-Signature=${'a'.repeat(64)}`,
    key,
    expiresIn: 3600,
    expiresAt: new Date(issuedAtMs + 3_600_000).toISOString(),
  };
}

/** Some environments use a hidden TMPDIR, which the production path policy rejects.
 * Keep synthetic fixtures in the isolated checkout when that happens; each
 * test removes its unique directory in finally. Never relax the upload policy.
 */
function mediaFixtureRoot(osTemp: string): string {
  return osTemp.split(/[\\/]/).some(part => part.startsWith('.')) ? process.cwd() : osTemp;
}

describe('media tools', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    getVerifiedMediaCallerSpy.mockReturnValue(null);
    server = createMockServer();
    registerMediaTools(server as any);
  });

  // =========================================================================
  // upload_media
  // =========================================================================
  describe('upload_media', () => {
    it('uploads an external URL to R2 and returns r2_key', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          url: 'https://r2-signed-url.example.com/image.png',
          key: 'org_1/user_1/images/2026-04-03/abc.png',
          size: 512000,
          contentType: 'image/png',
        },
        error: null,
      });

      const handler = server.getHandler('upload_media')!;
      const result = await handler({ source: 'https://example.com/photo.png' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Media uploaded successfully');
      expect(result.content[0].text).toContain('Media key: …/2026-04-03/abc.png');
      expect(mockCallEdge).toHaveBeenCalledWith(
        'upload-to-r2',
        expect.objectContaining({
          url: 'https://example.com/photo.png',
          contentType: 'image/png',
        }),
        expect.objectContaining({ timeoutMs: 60_000 })
      );
    });

    it('returns JSON format when requested', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          url: 'https://signed.example.com/img.jpg',
          key: 'org_1/user_1/images/2026-04-03/def.jpg',
          size: 256000,
          contentType: 'image/jpeg',
        },
        error: null,
      });

      const handler = server.getHandler('upload_media')!;
      const result = await handler({
        source: 'https://example.com/photo.jpg',
        response_format: 'json',
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.r2_key).toBe('org_1/user_1/images/2026-04-03/def.jpg');
      expect(parsed.signed_url).toBe('https://signed.example.com/img.jpg');
      expect(parsed.size).toBe(256000);
    });

    it('returns error when upload fails', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Storage quota exceeded',
      });

      const handler = server.getHandler('upload_media')!;
      const result = await handler({ source: 'https://example.com/big-video.mp4' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Upload failed: Storage quota exceeded');
    });

    it('returns error when upload returns no key', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          url: 'https://signed.example.com',
          key: '',
          size: 0,
          contentType: '',
        },
        error: null,
      });

      const handler = server.getHandler('upload_media')!;
      const result = await handler({ source: 'https://example.com/photo.png' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('no R2 key');
    });

    it('infers content type from file extension', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          url: 'https://signed.example.com/vid.mp4',
          key: 'org_1/user_1/videos/2026-04-03/vid.mp4',
          size: 5000000,
          contentType: 'video/mp4',
        },
        error: null,
      });

      const handler = server.getHandler('upload_media')!;
      await handler({ source: 'https://cdn.example.com/video.mp4' });
      expect(mockCallEdge).toHaveBeenCalledWith(
        'upload-to-r2',
        expect.objectContaining({ contentType: 'video/mp4' }),
        expect.any(Object)
      );
    });

    it('passes project_id to upload-to-r2', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          url: 'https://s.com/x',
          key: 'k',
          size: 100,
          contentType: 'image/png',
        },
        error: null,
      });

      const handler = server.getHandler('upload_media')!;
      await handler({ source: 'https://example.com/img.png', project_id: 'proj-123' });
      expect(mockCallEdge).toHaveBeenCalledWith(
        'upload-to-r2',
        expect.objectContaining({ projectId: 'proj-123' }),
        expect.any(Object)
      );
    });

    // -----------------------------------------------------------------------
    // file_data / base64 path (remote-agent upload)
    // -----------------------------------------------------------------------
    describe('file_data (base64) path', () => {
      // 1x1 PNG
      const TINY_PNG_B64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=';

      it('uploads raw base64 + content_type and returns r2_key', async () => {
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            url: 'https://signed.example.com/tiny.png',
            key: 'org_1/user_1/images/2026-04-21/tiny.png',
            size: 70,
            contentType: 'image/png',
          },
          error: null,
        });

        const handler = server.getHandler('upload_media')!;
        const result = await handler({
          file_data: TINY_PNG_B64,
          file_name: 'tiny.png',
          content_type: 'image/png',
        });

        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain('Media uploaded successfully');

        expect(mockCallEdge).toHaveBeenCalledWith(
          'upload-to-r2',
          expect.objectContaining({
            contentType: 'image/png',
            fileName: 'tiny.png',
            fileData: expect.stringMatching(/^data:image\/png;base64,/),
          }),
          expect.objectContaining({ timeoutMs: 60_000 })
        );
      });

      it('auto-extracts content_type from a data: URI prefix', async () => {
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            url: 'https://signed.example.com/x.jpg',
            key: 'org_1/user_1/images/2026-04-21/x.jpg',
            size: 100,
            contentType: 'image/jpeg',
          },
          error: null,
        });

        const handler = server.getHandler('upload_media')!;
        const result = await handler({
          file_data: `data:image/jpeg;base64,${TINY_PNG_B64}`,
          file_name: 'x.jpg',
        });

        expect(result.isError).toBeFalsy();
        expect(mockCallEdge).toHaveBeenCalledWith(
          'upload-to-r2',
          expect.objectContaining({ contentType: 'image/jpeg' }),
          expect.any(Object)
        );
      });

      it('rejects when content_type is missing and there is no data: prefix', async () => {
        const handler = server.getHandler('upload_media')!;
        const result = await handler({ file_data: TINY_PNG_B64, file_name: 'mystery.bin' });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('content_type is required');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('rejects content_type not in the upload allowlist', async () => {
        const handler = server.getHandler('upload_media')!;
        const result = await handler({
          file_data: TINY_PNG_B64,
          content_type: 'application/x-msdownload',
          file_name: 'evil.exe',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('not supported');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('rejects oversized base64 (>10MB decoded) before calling the EF', async () => {
        // ~11MB of base64 'A' chars decodes to ~8.25MB of bytes? let's use enough to exceed 10MB.
        // MAX_BASE64_SIZE = 10MB decoded -> base64 length >= 10MB * 4/3 ≈ 13.34MB of chars.
        const oversize = 'A'.repeat(14 * 1024 * 1024);

        const handler = server.getHandler('upload_media')!;
        const result = await handler({
          file_data: oversize,
          content_type: 'image/png',
          file_name: 'huge.png',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('10MB');
        expect(result.content[0].text).toContain('presigned PUT');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('rejects invalid base64 characters', async () => {
        const handler = server.getHandler('upload_media')!;
        const result = await handler({
          file_data: 'not*valid*base64!!!',
          content_type: 'image/png',
          file_name: 'bad.png',
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('not valid base64');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });

      it('basename-sanitizes file_name to prevent path traversal', async () => {
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            url: 'https://signed.example.com/evil.png',
            key: 'org_1/user_1/images/2026-04-21/evil.png',
            size: 70,
            contentType: 'image/png',
          },
          error: null,
        });

        const handler = server.getHandler('upload_media')!;
        await handler({
          file_data: TINY_PNG_B64,
          content_type: 'image/png',
          file_name: '../../../etc/passwd/evil.png',
        });

        expect(mockCallEdge).toHaveBeenCalledWith(
          'upload-to-r2',
          expect.objectContaining({ fileName: 'evil.png' }),
          expect.any(Object)
        );
      });

      it('blocks local file paths in HTTP transport mode and directs to file_data', async () => {
        // HTTP transport set by mcp-server/src/http.ts at boot; vitest defaults to
        // unset (effectively non-stdio), so the default-deny branch trips.
        const prior = process.env.MCP_TRANSPORT;
        delete process.env.MCP_TRANSPORT;
        try {
          const handler = server.getHandler('upload_media')!;
          const result = await handler({ source: '/definitely/not/a/real/path.png' });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('not accepted on the cloud MCP server');
          expect(result.content[0].text).toContain('file_data');
        } finally {
          if (prior !== undefined) process.env.MCP_TRANSPORT = prior;
        }
      });

      it('falls back to the readable "File not found" error in stdio transport', async () => {
        const prior = process.env.MCP_TRANSPORT;
        process.env.MCP_TRANSPORT = 'stdio';
        try {
          const handler = server.getHandler('upload_media')!;
          const result = await handler({ source: '/definitely/not/a/real/path.png' });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('File not found');
          expect(result.content[0].text).toContain('file_data');
        } finally {
          if (prior === undefined) delete process.env.MCP_TRANSPORT;
          else process.env.MCP_TRANSPORT = prior;
        }
      });

      it('sends fileSize on the presigned-PUT request for large local files', async () => {
        // get-signed-url has required a positive fileSize since #876 (2026-05-26);
        // omitting it 400s every >10MB upload_media call (found live 2026-07-22).
        const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const dir = mkdtempSync(join(mediaFixtureRoot(tmpdir()), 'sn-media-test-'));
        const bigPath = join(dir, 'big.mp4');
        const bigSize = 11 * 1024 * 1024;
        writeFileSync(bigPath, Buffer.alloc(bigSize));
        const prior = process.env.MCP_TRANSPORT;
        process.env.MCP_TRANSPORT = 'stdio';
        try {
          mockCallEdge.mockResolvedValueOnce({
            data: { url: 'https://put.example.com/x', key: 'org_1/user_1/big.mp4' },
            error: null,
          });
          // The PUT itself + follow-up signing are network calls; stub fetch.
          const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockResolvedValue(new Response(null, { status: 200 }));
          try {
            const handler = server.getHandler('upload_media')!;
            await handler({ source: bigPath, content_type: 'video/mp4' });
            expect(mockCallEdge).toHaveBeenCalledWith(
              'get-signed-url',
              expect.objectContaining({ operation: 'put', fileSize: bigSize }),
              expect.anything()
            );
          } finally {
            fetchSpy.mockRestore();
          }
        } finally {
          if (prior === undefined) delete process.env.MCP_TRANSPORT;
          else process.env.MCP_TRANSPORT = prior;
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('errors when neither source nor file_data is provided', async () => {
        const handler = server.getHandler('upload_media')!;
        const result = await handler({});

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('source');
        expect(result.content[0].text).toContain('file_data');
        expect(mockCallEdge).not.toHaveBeenCalled();
      });
    });
  });

  // =========================================================================
  // get_media_url
  // =========================================================================
  describe('get_media_url', () => {
    it('signs an R2 key and returns the URL', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: {
          signedUrl: 'https://r2-fresh-signed.example.com/img.png',
          key: 'org_1/user_1/img.png',
          expiresIn: 3600,
        },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'org_1/user_1/img.png' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain(
        'Signed URL: https://r2-fresh-signed.example.com/img.png'
      );
      expect(result.content[0].text).toContain('Expires in: 3600s');
      expect(mockCallEdge).toHaveBeenCalledWith(
        'get-signed-url',
        expect.objectContaining({ r2Key: 'org_1/user_1/img.png', operation: 'get' }),
        expect.objectContaining({ timeoutMs: 10_000 })
      );
    });

    it('returns JSON format when requested', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: 'https://signed.example.com/x', key: 'k', expiresIn: 3600 },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'some/key', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.signed_url).toBe('https://signed.example.com/x');
      expect(parsed.r2_key).toBe('some/key');
      expect(parsed.expires_in).toBe(3600);
    });

    it('accepts the r2:// key returned by check_status', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: 'https://signed.example.com/video.mp4', expiresIn: 3600 },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({
        r2_key: 'r2://org_1/user_1/project_1/videos/generated.mp4',
        response_format: 'json',
      });

      expect(result.isError).toBeFalsy();
      expect(mockCallEdge).toHaveBeenCalledWith(
        'get-signed-url',
        { r2Key: 'org_1/user_1/project_1/videos/generated.mp4', operation: 'get' },
        { timeoutMs: 10_000 }
      );
      expect(JSON.parse(result.content[0].text).r2_key).toBe(
        'r2://org_1/user_1/project_1/videos/generated.mp4'
      );
    });

    it('returns error when signing fails', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Key not found',
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'nonexistent/key' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to sign R2 key');
    });

    it('defaults expires_in to 3600 when not in response', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: 'https://signed.example.com/x', key: 'k' },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'some/key', response_format: 'json' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.expires_in).toBe(3600);
    });

    it('returns error when no signed URL in response', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: '', key: 'k', expiresIn: 0 },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'some/key' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('No signed URL returned');
    });

    it('registers only the exact result from a successful authenticated GET signer call', async () => {
      const caller = { userId: VERIFIED_USER_ID, projectId: VERIFIED_PROJECT_ID };
      const signerData = makeVerifiedSignerData('verified.png');
      getVerifiedMediaCallerSpy.mockReturnValue(caller);
      mockCallEdge.mockResolvedValueOnce({ data: signerData, error: null });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: signerData.key });

      expect(result.isError).toBeFalsy();
      expect(getVerifiedMediaCallerSpy).toHaveBeenCalledTimes(1);
      expect(getVerifiedMediaCallerSpy.mock.invocationCallOrder[0]).toBeLessThan(
        mockCallEdge.mock.invocationCallOrder[0]
      );
      expect(registerVerifiedMediaReferenceSpy).toHaveBeenCalledWith(result, {
        caller,
        key: signerData.key,
        url: signerData.url,
        expiresAt: signerData.expiresAt,
        path: ['content', 0, 'text'],
        extraPaths: [['structuredContent', 'signed_url']],
      });
      expect(verifiedMediaReferences.getVerifiedMediaReferences(result, caller)).toHaveLength(2);
    });

    it('does not register a successful signer response without an authenticated caller', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: makeVerifiedSignerData('unauthenticated.png'),
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      await handler({ r2_key: 'project_1/user_1/x.png' });

      expect(registerVerifiedMediaReferenceSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // get_media_url — 1f (2026-07-17 sweep): legacy keys + job_id handoff
  // =========================================================================
  describe('get_media_url legacy-key / job_id handling (1f)', () => {
    it('accepts a job_id and asks the EF to resolve the key via the job row', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: 'https://signed.example.com/from-job.mp4', expiresIn: 3600 },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: '00000000-0000-4000-8000-000000000042' });
      expect(result.isError).toBeFalsy();
      expect(mockCallEdge).toHaveBeenCalledWith(
        'get-signed-url',
        expect.objectContaining({
          jobId: '00000000-0000-4000-8000-000000000042',
          operation: 'get',
        }),
        expect.objectContaining({ timeoutMs: 10_000 })
      );
    });

    it('treats a bare UUID passed as r2_key as a job_id (check_status handoff)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: 'https://signed.example.com/from-job.mp4', expiresIn: 3600 },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: '00000000-0000-4000-8000-000000000042' });
      expect(result.isError).toBeFalsy();
      const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
      expect(body.jobId).toBe('00000000-0000-4000-8000-000000000042');
      expect(body.r2Key).toBeUndefined();
    });

    it('errors when neither r2_key nor job_id is provided', async () => {
      const handler = server.getHandler('get_media_url')!;
      const result = await handler({});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/r2_key or job_id/i);
    });

    it('falls back to job_id when the relayed r2_key is [REDACTED]-corrupted', async () => {
      // Callers relay the whole check_status payload (both fields). A legacy
      // corrupted key must NOT abort the call — resolve via job_id instead.
      // Codex adversarial review, 2026-07-24.
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: 'https://signed.example.com/from-job.mp4', expiresIn: 3600 },
        error: null,
      });
      const handler = server.getHandler('get_media_url')!;
      const result = await handler({
        r2_key: 'org_x/user_y/videos/2026-07-24/generated_1784876885021_[REDACTED:phone_us].mp4',
        job_id: '00000000-0000-4000-8000-000000000042',
      });
      expect(result.isError).toBeFalsy();
      const body = mockCallEdge.mock.calls[0][1] as Record<string, unknown>;
      expect(body.jobId).toBe('00000000-0000-4000-8000-000000000042');
      expect(body.r2Key).toBeUndefined();
    });

    it('errors on a [REDACTED]-corrupted r2_key only when no job_id is available', async () => {
      const handler = server.getHandler('get_media_url')!;
      const result = await handler({
        r2_key: 'org_x/user_y/videos/2026-07-24/generated_1784876885021_[REDACTED:phone_us].mp4',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/placeholder/i);
      expect(result.content[0].text).toMatch(/job_id/i);
    });

    it('adds ownership-tracking guidance on a 403 access-denied error', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Forbidden (HTTP 403): permission_denied. This action is not permitted.',
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'legacy/odd-format/file.png' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/predate ownership tracking/i);
      expect(result.content[0].text).toMatch(/job_id/i);
    });
  });

  // =========================================================================
  // get_media_url — #2568: provider-URL re-host fallback
  //
  // A just-completed job can have a provider result_url (http/https) with no
  // durable R2 copy yet. get-signed-url's jobId path 404s with "No durable
  // media" / "stored a provider URL" for that state. Instead of surfacing
  // that as a hard error, get_media_url falls back to the job's raw
  // result_url, marked ephemeral, so the caller isn't blocked mid-poll.
  // =========================================================================
  describe('get_media_url provider-URL fallback (#2568)', () => {
    const JOB_ID = '00000000-0000-4000-8000-0000000000aa';

    it('falls back to the provider result_url when the EF reports no durable media yet', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'No durable media: This job stored a provider URL, not durable R2 media — use check_status to retrieve it.',
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          job: {
            id: JOB_ID,
            status: 'completed',
            result_url: 'https://provider.example.com/video.mp4',
          },
        },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID, response_format: 'json' });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.signed_url).toBe('https://provider.example.com/video.mp4');
      expect(parsed.ephemeral).toBe(true);
      expect(parsed.r2_key).toBeNull();
      expect(parsed.job_id).toBe(JOB_ID);
      expect(parsed.note).toMatch(/re-host|provider/i);

      expect(mockCallEdge).toHaveBeenCalledWith('mcp-data', {
        action: 'job-status',
        jobId: JOB_ID,
      });
    });

    it('falls back to the provider result_url in text format too', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'No durable media: This job stored a provider URL, not durable R2 media — use check_status to retrieve it.',
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          job: {
            id: JOB_ID,
            status: 'completed',
            result_url: 'https://provider.example.com/img.png',
          },
        },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('https://provider.example.com/img.png');
      expect(result.content[0].text).toMatch(/ephemeral/i);
    });

    it('does not fall back for r2_key-only lookups (no job_id to re-query)', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'No durable media: This job stored a provider URL, not durable R2 media — use check_status to retrieve it.',
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ r2_key: 'org_1/user_1/legacy/oddkey.png' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to sign R2 key');
      // Only the initial signing call — no job-status re-query without a job id.
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    });

    it('falls through to the normal error when the job-status re-query has no usable provider URL', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'No durable media: This job stored a provider URL, not durable R2 media — use check_status to retrieve it.',
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          job: {
            id: JOB_ID,
            status: 'completed',
            result_url: null,
          },
        },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to sign R2 key');
    });
  });

  // =========================================================================
  // get_media_url — rendering / failed / cancelled job status reporting
  // =========================================================================
  describe('get_media_url rendering and failed job status handling', () => {
    const JOB_ID = '00000000-0000-4000-8000-0000000000bb';

    beforeEach(() => {
      mockCallEdge.mockReset();
    });

    it.each([
      { status: 'queued', progress: undefined },
      { status: 'pending', progress: undefined },
      { status: 'rendering', progress: 30 },
      { status: 'processing', progress: 65 },
    ])(
      'reports still rendering instead of 404 when job status is $status',
      async ({ status, progress }) => {
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: 'No durable media: This job has no stored media result.',
          failure: { kind: 'http', status: 404 },
        });
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            job: {
              id: JOB_ID,
              status,
              result_url: null,
              ...(progress !== undefined ? { progress } : {}),
            },
          },
          error: null,
        });

        const handler = server.getHandler('get_media_url')!;
        const result = await handler({ job_id: JOB_ID });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(result.content[0].text).toMatch(/still rendering/i);
        expect(result.content[0].text).toContain(JOB_ID);
        expect(result.content[0].text).toContain(status);
        expect(result.content[0].text).toMatch(/check_status/i);
        expect(result.content[0].text).toMatch(/get_media_url/i);
        if (progress !== undefined) {
          expect(result.content[0].text).toContain(`${progress}%`);
        }
        expect(result.content[0].text).not.toMatch(/\b404\b|not found|failed to sign r2 key/i);
      }
    );

    it('never exposes an in-progress result_url while still rendering', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error:
          'No durable media: This job stored a provider URL, not durable R2 media — use check_status to retrieve it.',
        failure: { kind: 'http', status: 404 },
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          job: {
            id: JOB_ID,
            status: 'processing',
            result_url: 'https://provider.example.com/in-progress.mp4',
          },
        },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID, response_format: 'json' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toMatch(/still rendering/i);
      expect(result.content[0].text).not.toContain('in-progress.mp4');
      expect(result.content[0].text).not.toMatch(/\b404\b|failed to sign r2 key/i);
    });

    it('reports job failure cleanly when status is failed', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'No durable media: This job has no stored media result.',
        failure: { kind: 'http', status: 404 },
      });
      mockCallEdge.mockResolvedValueOnce({
        data: {
          success: true,
          job: {
            id: JOB_ID,
            status: 'failed',
            result_url: null,
            error_message: 'Generation failed. Retry or choose another model.',
          },
        },
        error: null,
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0].text).toMatch(/media generation failed/i);
      expect(result.content[0].text).toContain(JOB_ID);
      expect(result.content[0].text).toContain('Generation failed. Retry or choose another model.');
      expect(result.content[0].text).not.toMatch(/\b404\b|not found|failed to sign r2 key/i);
    });

    it.each(['cancelled', 'canceled'])(
      'reports job cancellation cleanly when status is %s',
      async status => {
        mockCallEdge.mockResolvedValueOnce({
          data: null,
          error: 'No durable media: This job has no stored media result.',
          failure: { kind: 'http', status: 404 },
        });
        mockCallEdge.mockResolvedValueOnce({
          data: {
            success: true,
            job: {
              id: JOB_ID,
              status,
              result_url: null,
              error_message: 'Cancelled by user.',
            },
          },
          error: null,
        });

        const handler = server.getHandler('get_media_url')!;
        const result = await handler({ job_id: JOB_ID });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(result.content[0].text).toMatch(/cancelled/i);
        expect(result.content[0].text).toContain(JOB_ID);
        expect(result.content[0].text).toContain('Cancelled by user.');
        expect(result.content[0].text).not.toMatch(/\b404\b|not found|failed to sign r2 key/i);
      }
    );

    it('preserves missing-job 404 error when job-status reports Job not found', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Job not found: No job with that id belongs to this user.',
        failure: { kind: 'http', status: 404 },
      });
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: 'Job not found',
        failure: { kind: 'http', status: 404 },
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to sign R2 key');
      expect(result.content[0].text).toContain('Job not found');
      expect(mockCallEdge).toHaveBeenCalledTimes(2);
    });

    it('preserves 403 ownership refusal without falling back to job-status', async () => {
      mockCallEdge.mockResolvedValueOnce({
        data: null,
        error: "Forbidden (HTTP 403): permission_denied. This action isn't permitted.",
        failure: { kind: 'http', status: 403, code: 'permission_denied' },
      });

      const handler = server.getHandler('get_media_url')!;
      const result = await handler({ job_id: JOB_ID });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to sign R2 key');
      expect(result.content[0].text).toContain('403');
      expect(mockCallEdge).toHaveBeenCalledTimes(1);
    });
  });
});

// All local-file fixtures are synthetic; provider calls remain mocked.
describe('local media boundary', () => {
  it.each([
    '.env',
    '.env.production',
    '.ssh/id_rsa',
    '.aws/credentials',
    '.codex/auth.json',
    'private.pem',
    'private.key',
    '.secrets/photo.png',
    'credentials.png',
    'notes.txt',
  ])('rejects %s even with a media MIME override', async name => {
    const fs = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join, dirname } = await import('node:path');
    const dir = await fs.mkdtemp(join(mediaFixtureRoot(tmpdir()), 'media-boundary-'));
    const source = join(dir, name);
    const prior = process.env.MCP_TRANSPORT;
    process.env.MCP_TRANSPORT = 'stdio';
    vi.clearAllMocks();
    try {
      await fs.mkdir(dirname(source), { recursive: true });
      await fs.writeFile(source, 'synthetic non-media fixture');
      const server = createMockServer();
      registerMediaTools(server as any);
      const result = await server.getHandler('upload_media')!({
        source,
        content_type: 'image/png',
        file_name: 'safe.png',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Local media rejected/);
      expect(mockCallEdge).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.MCP_TRANSPORT;
      else process.env.MCP_TRANSPORT = prior;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['sensitive symlink', 'oversize', 'directory', 'hard link'])(
    'rejects a %s before upload',
    async scenario => {
      const fs = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = await fs.mkdtemp(join(mediaFixtureRoot(tmpdir()), 'media-boundary-'));
      const source = join(dir, 'asset.png');
      const prior = process.env.MCP_TRANSPORT;
      process.env.MCP_TRANSPORT = 'stdio';
      vi.clearAllMocks();
      try {
        if (scenario === 'sensitive symlink') {
          await fs.writeFile(join(dir, '.env'), 'synthetic fixture');
          await fs.symlink(join(dir, '.env'), source);
        } else if (scenario === 'oversize') {
          const handle = await fs.open(source, 'w');
          await handle.truncate(500 * 1024 * 1024 + 1);
          await handle.close();
        } else if (scenario === 'hard link') {
          await fs.writeFile(join(dir, 'original.png'), 'synthetic fixture');
          await fs.link(join(dir, 'original.png'), source);
        } else {
          await fs.mkdir(source);
        }
        vi.mocked(fs.open).mockClear();
        const server = createMockServer();
        registerMediaTools(server as any);
        const result = await server.getHandler('upload_media')!({
          source,
          content_type: 'image/png',
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(/Local media rejected/);
        // No descriptor was opened for reading: reject before allocating media bytes.
        expect(fs.open).not.toHaveBeenCalled();
        expect(mockCallEdge).not.toHaveBeenCalled();
      } finally {
        if (prior === undefined) delete process.env.MCP_TRANSPORT;
        else process.env.MCP_TRANSPORT = prior;
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('local media descriptor validation', () => {
  it.each(['parent swap', 'leaf swap', 'read mutation', 'valid.png', 'valid.mp4', 'valid.mp3'])(
    'handles %s with the validated descriptor',
    async scenario => {
      const fs = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = await fs.mkdtemp(join(mediaFixtureRoot(tmpdir()), 'media-descriptor-'));
      const mediaDir = join(dir, 'media');
      await fs.mkdir(mediaDir);
      const source = join(mediaDir, scenario.startsWith('valid') ? scenario : 'asset.png');
      const content = Buffer.from('synthetic media bytes');
      await fs.writeFile(source, content);
      const prior = process.env.MCP_TRANSPORT;
      process.env.MCP_TRANSPORT = 'stdio';
      vi.clearAllMocks();
      mockCallEdge.mockResolvedValue({
        data: { key: 'test/asset', size: content.length, contentType: 'image/png' },
        error: null,
      });
      const { open: originalOpen } =
        await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      let openSpy: ReturnType<typeof vi.spyOn> | undefined;
      try {
        if (scenario.endsWith('swap')) {
          openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
            if (scenario === 'parent swap') {
              const secrets = join(dir, '.secrets');
              await fs.mkdir(secrets);
              await fs.writeFile(join(secrets, 'asset.png'), 'synthetic sensitive bytes');
              await fs.rename(mediaDir, join(dir, 'original'));
              await fs.symlink(secrets, mediaDir);
            } else {
              await fs.rename(source, source + '.old');
              await fs.writeFile(source, 'replacement bytes');
            }
            return originalOpen(...args);
          });
        }
        if (scenario === 'read mutation') {
          openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
            const handle = await originalOpen(...args);
            const originalRead = handle.read.bind(handle);
            vi.spyOn(handle, 'read').mockImplementationOnce(
              async (buffer: any, offset: any, length: any, position: any) => {
                const result = await originalRead(buffer, offset, length, position);
                await fs.appendFile(source, 'changed during read');
                return result;
              }
            );
            return handle;
          });
        }
        const server = createMockServer();
        registerMediaTools(server as any);
        const result = await server.getHandler('upload_media')!({ source });
        if (scenario.endsWith('swap') || scenario === 'read mutation') {
          expect(result.isError).toBe(true);
          expect(mockCallEdge).not.toHaveBeenCalled();
        } else {
          expect(result.isError).toBe(false);
          expect(mockCallEdge).toHaveBeenCalledWith(
            'upload-to-r2',
            expect.objectContaining({
              fileData: expect.stringContaining(content.toString('base64')),
            }),
            expect.anything()
          );
        }
      } finally {
        openSpy?.mockRestore();
        if (prior === undefined) delete process.env.MCP_TRANSPORT;
        else process.env.MCP_TRANSPORT = prior;
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('GET media handler composed with the real scanner wrapper', () => {
  it.each(['text', 'json'] as const)(
    'withholds a phone-bearing signed query in %s format',
    async format => {
      mockCallEdge.mockReset();
      const url = 'https://media.example.invalid/a?X-Amz-Signature=415-555-0199';
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: url, expiresIn: 3600 },
        error: null,
      });
      const server = createMockServer();
      registerMediaTools(server as any);
      const handler = server.getHandler('get_media_url')!;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('Unexpected network request in synthetic GET media test');
      });
      try {
        const result = await wrapToolWithScanner(
          'get_media_url',
          handler
        )({
          r2_key: 'org_personal/user_system/images/fixture.png',
          response_format: format,
        });
        expect(mockCallEdge).toHaveBeenCalledTimes(1);
        expect(mockCallEdge).toHaveBeenCalledWith(
          'get-signed-url',
          expect.objectContaining({ operation: 'get' }),
          expect.anything()
        );
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain('Do not retry automatically');
        expect(JSON.stringify(result)).not.toContain(url);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    }
  );

  it.each([
    'https://media.example.invalid/a%2Fb?sig=abcdef#part',
    // #4493 Fable HOLD: a bare 10-digit run in a signature is not a phone number.
    'https://media.example.invalid/a?X-Amz-Expires=3600&X-Amz-Signature=ab4155550199cd',
  ])(
    'preserves a detector-clean GET URL byte-for-byte through the real handler and wrapper: %s',
    async url => {
      mockCallEdge.mockReset();
      mockCallEdge.mockResolvedValueOnce({
        data: { signedUrl: url, expiresIn: 3600 },
        error: null,
      });
      const server = createMockServer();
      registerMediaTools(server as any);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('Unexpected network request in synthetic GET media test');
      });
      try {
        const result = await wrapToolWithScanner(
          'get_media_url',
          server.getHandler('get_media_url')!
        )({
          r2_key: 'org_personal/user_system/images/fixture.png',
          response_format: 'json',
        });
        expect(result.isError).toBeFalsy();
        expect(JSON.parse(result.content[0].text).signed_url).toBe(url);
        expect(mockCallEdge).toHaveBeenCalledTimes(1);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    }
  );
});
