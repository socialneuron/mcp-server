import { describe, expect, it, vi } from 'vitest';
import { uploadAppFile, type UploadBridge } from '../../apps/upload-session/src/upload.js';
import { registerUploadSessionApp } from './upload-session.js';

const id = '11111111-1111-4111-8111-111111111111';
const attempt = '22222222-2222-4222-8222-222222222222';
const url = 'https://media.socialneuron.com/_upload/eyJ4IjoxfQ.' + 'a'.repeat(43);
const session = {
  session_id: id,
  project_id: id,
  expires_at: '2099-01-01T00:00:00Z',
  status: 'completed',
  slots: [
    {
      index: 0,
      label: 'Cover',
      kind: 'image',
      max_bytes: 100,
      status: 'ready',
      r2_key: 'canonical/key',
    },
  ],
};
const ref = { session_id: id, project_id: id, slot_index: 0 };
function bridge(sign: unknown) {
  const call = vi
    .fn()
    .mockResolvedValueOnce({ structuredContent: sign })
    .mockResolvedValueOnce({ structuredContent: session });
  return { callServerTool: call } as UploadBridge & { callServerTool: typeof call };
}
describe('upload MCP App file transfer', () => {
  it('sends only metadata through MCP and bytes directly to the signed media URL', async () => {
    const b = bridge({
      attempt_id: attempt,
      transport: 'put',
      expires_at: '2099-01-01T00:00:00Z',
      upload_url: url,
    });
    const fetcher = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const file = new File(['safe'], 'cover.png', { type: 'image/png' });
    const result = await uploadAppFile(
      b,
      ref,
      file,
      100,
      id,
      () => {},
      new AbortController().signal,
      fetcher
    );
    expect(result.status).toBe('completed');
    expect(JSON.stringify(b.callServerTool.mock.calls)).not.toContain('safe');
    expect(b.callServerTool.mock.calls.map(c => c[0].name)).toEqual([
      'create_upload_url',
      'complete_upload_session',
    ]);
    expect(fetcher.mock.calls[0][0]).toBe(url);
    expect(fetcher.mock.calls[0][1]).toMatchObject({
      method: 'PUT',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  });
  it.each([
    'https://evil.example/put',
    'https://media.socialneuron.com/read/token',
    'https://media.socialneuron.com/_upload/token?x=1',
  ])('refuses non-upload capability destinations %s', async upload_url => {
    const b = bridge({
      attempt_id: attempt,
      transport: 'put',
      expires_at: '2099-01-01T00:00:00Z',
      upload_url,
    });
    const fetcher = vi.fn();
    await expect(
      uploadAppFile(
        b,
        ref,
        new File(['safe'], 'a.png', { type: 'image/png' }),
        100,
        id,
        () => {},
        new AbortController().signal,
        fetcher
      )
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not finalize a failed PUT or a local size violation', async () => {
    const b = bridge({
      attempt_id: attempt,
      transport: 'put',
      expires_at: '2099-01-01T00:00:00Z',
      upload_url: url,
    });
    const fetcher = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
    await expect(
      uploadAppFile(
        b,
        ref,
        new File(['safe'], 'a.png', { type: 'image/png' }),
        100,
        id,
        () => {},
        new AbortController().signal,
        fetcher
      )
    ).rejects.toThrow();
    expect(b.callServerTool).toHaveBeenCalledTimes(1);
    const local = bridge({});
    await expect(
      uploadAppFile(
        local,
        ref,
        new File(['large'], 'a.png', { type: 'image/png' }),
        4,
        id,
        () => {},
        new AbortController().signal,
        fetcher
      )
    ).rejects.toThrow();
    expect(local.callServerTool).not.toHaveBeenCalled();
  });
  it('uploads exact multipart slices in order and skips only persisted matching parts', async () => {
    const file = new File(
      [new Uint8Array(8 * 1024 * 1024), new Uint8Array([1, 2, 3, 4])],
      'clip.mp4',
      { type: 'video/mp4' }
    );
    const sign = {
      attempt_id: attempt,
      transport: 'multipart',
      expires_at: '2099-01-01T00:00:00Z',
      part_size: 8 * 1024 * 1024,
      total_parts: 2,
      parts: [{ part_number: 2, size_bytes: 4, upload_url: url }],
      uploaded_parts: [{ part_number: 1, size_bytes: 8 * 1024 * 1024, etag: 'existing' }],
    };
    const b = bridge(sign);
    const fetcher = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    await uploadAppFile(
      b,
      ref,
      file,
      500 * 1024 * 1024,
      id,
      () => {},
      new AbortController().signal,
      fetcher
    );
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][1].body.size).toBe(4);
  });
  it('rejects a forged part size before sending file bytes', async () => {
    const b = bridge({
      attempt_id: attempt,
      transport: 'multipart',
      expires_at: '2099-01-01T00:00:00Z',
      part_size: 8 * 1024 * 1024,
      total_parts: 1,
      parts: [{ part_number: 1, size_bytes: 3, upload_url: url }],
      uploaded_parts: [],
    });
    const fetcher = vi.fn();
    await expect(
      uploadAppFile(
        b,
        ref,
        new File(['safe'], 'a.mp4', { type: 'video/mp4' }),
        100,
        id,
        () => {},
        new AbortController().signal,
        fetcher
      )
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('refuses completion attesting a different session', async () => {
    const b = bridge({
      attempt_id: attempt,
      transport: 'put',
      expires_at: '2099-01-01T00:00:00Z',
      upload_url: url,
    });
    b.callServerTool.mockResolvedValueOnce({
      structuredContent: { ...session, session_id: attempt },
    });
    // Reset preserves a deterministic two-call response sequence.
    b.callServerTool
      .mockReset()
      .mockResolvedValueOnce({
        structuredContent: {
          attempt_id: attempt,
          transport: 'put',
          expires_at: '2099-01-01T00:00:00Z',
          upload_url: url,
        },
      })
      .mockResolvedValueOnce({ structuredContent: { ...session, session_id: attempt } });
    await expect(
      uploadAppFile(
        b,
        ref,
        new File(['safe'], 'a.png', { type: 'image/png' }),
        100,
        id,
        () => {},
        new AbortController().signal,
        vi.fn().mockResolvedValue(new Response('{}'))
      )
    ).rejects.toThrow();
  });
});
describe('upload MCP App resource', () => {
  it('registers only a versioned resource with narrowly scoped network access', () => {
    const registerResource = vi.fn();
    registerUploadSessionApp({ registerResource } as never);
    expect(registerResource.mock.calls[0][0]).toBe('ui://upload-session/v1/mcp-app.html');
    expect(registerResource.mock.calls[0][2]._meta.ui.csp).toEqual({
      connectDomains: ['https://media.socialneuron.com'],
      resourceDomains: [],
      frameDomains: [],
    });
  });
});
