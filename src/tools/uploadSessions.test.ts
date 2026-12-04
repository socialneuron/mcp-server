import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockServer } from '../test-setup.js';
import { executeUploadSessionAction, registerUploadSessionTools } from './uploadSessions.js';
import { registerConnectionTools } from './connections.js';
import { callEdgeFunction } from '../lib/edge-function.js';
import { resolveProjectStrict } from '../lib/supabase.js';
import { checkRateLimit } from '../lib/rate-limit.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const makeSlot = (index = 0, ready = false) => ({
  index,
  label: 'Slide ' + (index + 1),
  kind: 'image',
  max_bytes: 100000,
  status: ready ? 'ready' : 'empty',
  size_bytes: ready ? 500 : null,
  content_type: ready ? 'image/png' : null,
  ...(ready
    ? {
        r2_key: 'org_test/user_test/project_test/slot-' + index + '.png',
        content_history_id: OTHER,
      }
    : {}),
});
const session = (status = 'open', slots = [makeSlot()]) => ({
  session_id: SESSION,
  project_id: PROJECT,
  expires_at: '2026-10-06T12:20:00.000Z',
  status,
  slots,
});
const createReply = () => ({
  ...session(),
  upload_url: 'https://socialneuron.com/upload-session/' + SESSION,
});
const edge = vi.mocked(callEdgeFunction);
let server: ReturnType<typeof createMockServer>;
function handler(name: string) {
  const result = server.getHandler(name);
  expect(result, name + ' must register').toBeTypeOf('function');
  return result!;
}
function request(extra = {}) {
  return handler('request_upload_session')({
    slots: [{ label: 'Slide 1', kind: 'image' }],
    ...extra,
  });
}
function wait(extra = {}, signal?: AbortSignal) {
  return handler('wait_for_upload')(
    { session_id: SESSION, timeout_s: 5, poll_interval_s: 2, ...extra },
    { signal }
  );
}

describe('upload session handoff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: PROJECT });
    server = createMockServer();
    registerUploadSessionTools(server as never);
    registerConnectionTools(server as never);
  });
  afterEach(() => vi.useRealTimers());

  it('validates REST requests before resolving a project or calling upstream', async () => {
    const result = await executeUploadSessionAction('sign', { session_id: 'invalid' });
    expect(result.isError).toBe(true);
    expect(resolveProjectStrict).not.toHaveBeenCalled();
    expect(edge).not.toHaveBeenCalled();
  });

  it('reads REST status only within the strictly resolved project', async () => {
    edge.mockResolvedValueOnce({ data: session(), error: null });
    const result = await executeUploadSessionAction('get', { session_id: SESSION });
    expect(resolveProjectStrict).toHaveBeenCalledWith(undefined);
    expect(edge).toHaveBeenCalledWith(
      'mcp-data',
      {
        action: 'upload-session-status',
        session_id: SESSION,
        project_id: PROJECT,
      },
      expect.objectContaining({ skipProjectIdEnrichment: true, redirect: 'error' })
    );
    expect(result.isError).toBe(false);
  });

  it('rejects status from another project without leaking its contents', async () => {
    edge.mockResolvedValueOnce({ data: { ...session(), project_id: OTHER }, error: null });
    const result = await executeUploadSessionAction('get', { session_id: SESSION });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(OTHER);
  });

  it('rate limits REST status before calling upstream', async () => {
    vi.mocked(checkRateLimit).mockReturnValueOnce({ allowed: false, retryAfter: 10 });
    const result = await executeUploadSessionAction('get', { session_id: SESSION });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('rate_limited');
    expect(edge).not.toHaveBeenCalled();
  });

  it('does not reflect signed URLs from upstream error fields', async () => {
    const secretUrl = 'https://media.socialneuron.com/_upload/secret.signature';
    edge.mockResolvedValueOnce({
      data: null,
      error: secretUrl,
      failure: { kind: 'http', status: 422, code: secretUrl },
    });
    const result = await executeUploadSessionAction('get', { session_id: SESSION });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secretUrl);
  });

  it.each(['get', 'sign', 'finalize'] as const)(
    'denies %s before upstream on project ambiguity',
    async action => {
      vi.mocked(resolveProjectStrict).mockResolvedValueOnce({
        error: 'ambiguous',
        projectId: null,
      } as never);
      const result = await executeUploadSessionAction(action, {
        session_id: SESSION,
        slot_index: 0,
        attempt_id: OTHER,
        content_type: 'image/png',
        size_bytes: 500,
      });
      expect(result.isError).toBe(true);
      expect(edge).not.toHaveBeenCalled();
    }
  );

  it('creates via the scoped gateway and mirrors typed output', async () => {
    edge.mockResolvedValueOnce({ data: createReply(), error: null });
    const result = await request({ request_id: OTHER });
    expect(result.isError).toBe(false);
    expect(edge).toHaveBeenCalledWith(
      'mcp-data',
      expect.objectContaining({
        action: 'upload-session-create',
        project_id: PROJECT,
        projectId: PROJECT,
        request_id: OTHER,
      }),
      expect.objectContaining({ timeoutMs: 10000 })
    );
    expect(result.structuredContent.session_id).toBe(SESSION);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it.each(['request_upload_session', 'wait_for_upload', 'complete_upload_session'])(
    'accepts PostgreSQL offset timestamps in %s responses',
    async name => {
      const data =
        name === 'request_upload_session'
          ? createReply()
          : session('completed', [makeSlot(0, true)]);
      edge.mockResolvedValueOnce({
        data: { ...data, expires_at: '2026-10-06T12:20:00.000+00:00' },
        error: null,
      });
      const result =
        name === 'request_upload_session'
          ? await request()
          : name === 'wait_for_upload'
            ? await wait()
            : await handler(name)({ session_id: SESSION, slot_index: 0, attempt_id: OTHER });
      expect(result.isError).toBe(false);
      expect(result.structuredContent.expires_at).toBe('2026-10-06T12:20:00.000+00:00');
    }
  );

  it.each(['expired', 'cancelled'])(
    'reports a partially-ready %s session without returning scheduling keys',
    async status => {
      edge.mockResolvedValueOnce({
        data: session(status, [makeSlot(0, true), makeSlot(1)]),
        error: null,
      });
      const result = await wait();
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toMatchObject({
        error_type: 'validation_error',
        session_id: SESSION,
        status,
      });
      expect(result.structuredContent.error.message).toContain('Request a new session');
      expect(result.structuredContent.schedule_post_hint).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(makeSlot(0, true).r2_key);
      expect(edge).toHaveBeenCalledTimes(1);
    }
  );

  it('refuses ambiguous projects without creating a session', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValue({ error: 'A project is required.' });
    expect((await request()).isError).toBe(true);
    expect(edge).not.toHaveBeenCalled();
  });

  it('refuses a mismatched project attestation or untrusted browser handoff', async () => {
    edge.mockResolvedValueOnce({ data: { ...createReply(), project_id: OTHER }, error: null });
    expect((await request()).isError).toBe(true);
    edge.mockResolvedValueOnce({
      data: { ...createReply(), upload_url: 'https://untrusted.invalid/upload' },
      error: null,
    });
    expect((await request()).isError).toBe(true);
  });

  it('does not retry flag-off creation or expose an upstream detail', async () => {
    edge.mockResolvedValue({
      data: null,
      error: 'private backend diagnostic',
      failure: { kind: 'http', status: 403, code: 'upload_session_disabled' },
    });
    const result = await request();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain('private backend diagnostic');
    expect(edge).toHaveBeenCalledTimes(1);
  });

  it('returns all completed keys in numeric slot order and a valid carousel hint', async () => {
    edge.mockResolvedValueOnce({
      data: session('completed', [makeSlot(1, true), makeSlot(0, true)]),
      error: null,
    });
    const result = await wait();
    expect(result.isError).toBe(false);
    expect(result.structuredContent.slots.map((slot: { index: number }) => slot.index)).toEqual([
      0, 1,
    ]);
    expect(result.structuredContent.schedule_post_hint).toEqual({
      r2_keys: [makeSlot(0, true).r2_key, makeSlot(1, true).r2_key],
      media_type: 'CAROUSEL_ALBUM',
    });
    expect(edge).toHaveBeenCalledWith(
      'mcp-data',
      { action: 'upload-session-status', session_id: SESSION },
      expect.objectContaining({ skipProjectIdEnrichment: true, timeoutMs: 5000 })
    );
  });

  it('rejects mismatched sessions, duplicate indexes and incomplete completed sessions', async () => {
    for (const data of [
      { ...session('completed', [makeSlot(0, true)]), session_id: OTHER },
      session('completed', [makeSlot(0, true), makeSlot(0, true)]),
      session('completed', [makeSlot()]),
    ]) {
      edge.mockResolvedValueOnce({ data, error: null });
      expect((await wait()).isError).toBe(true);
    }
  });

  it('times out partial uploads without publish keys and can retry the same session', async () => {
    edge.mockResolvedValue({
      data: session('open', [makeSlot(0, true), makeSlot(1)]),
      error: null,
    });
    const pending = wait();
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({
      timed_out: true,
      session_id: SESSION,
      slots_ready: 1,
    });
    expect(result.content[0].text).not.toContain(makeSlot(0, true).r2_key);
    expect(edge.mock.calls.map(call => call[2]?.timeoutMs)).toEqual([5000, 3000, 1000]);
    edge.mockResolvedValueOnce({ data: session('completed', [makeSlot(0, true)]), error: null });
    expect((await wait()).isError).toBe(false);
  });

  it.each([401, 403, 404, 409, 410, 413, 422])(
    'stops terminal HTTP %s after one poll',
    async status => {
      edge.mockResolvedValue({
        data: null,
        error: 'arbitrary backend prose',
        failure: { kind: 'http', status },
      });
      expect((await wait()).isError).toBe(true);
      expect(edge).toHaveBeenCalledTimes(1);
    }
  );

  it('retries a transient failure within the same deadline', async () => {
    edge
      .mockResolvedValueOnce({
        data: null,
        error: 'temporary',
        failure: { kind: 'http', status: 503 },
      })
      .mockResolvedValueOnce({ data: session('completed', [makeSlot(0, true)]), error: null });
    const pending = wait();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await pending).isError).toBe(false);
    expect(edge).toHaveBeenCalledTimes(2);
  });

  it.each(['expired', 'cancelled'])('stops a %s session without returning keys', async status => {
    edge.mockResolvedValueOnce({ data: session(status), error: null });
    const result = await wait();
    expect(result.isError).toBe(true);
    expect(edge).toHaveBeenCalledTimes(1);
  });

  it('shares the three-wait budget with connection waits and releases it on cancellation', async () => {
    edge.mockImplementation(async (_fn, body) =>
      body.action === 'connected-accounts'
        ? { data: { success: true, accounts: [] }, error: null }
        : { data: session(), error: null }
    );
    const controllers = Array.from({ length: 3 }, () => new AbortController());
    const pending = [
      handler('wait_for_connection')(
        { platform: 'instagram', project_id: PROJECT, timeout_s: 5, poll_interval_s: 2 },
        { signal: controllers[0].signal }
      ),
      wait({}, controllers[1].signal),
      wait({}, controllers[2].signal),
    ];
    await vi.advanceTimersByTimeAsync(0);
    let refusedImmediately = false;
    const fourth = wait().then(result => {
      refusedImmediately = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(0);
    const refusedBeforeTimeout = refusedImmediately;
    controllers.forEach(controller => controller.abort());
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(pending);
    const denied = await fourth;
    expect(refusedBeforeTimeout).toBe(true);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('concurrent');
    edge.mockResolvedValueOnce({ data: session('completed', [makeSlot(0, true)]), error: null });
    expect((await wait()).isError).toBe(false);
  });
});

describe('direct signed upload capabilities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerUploadSessionTools(server as never);
  });
  const args = { session_id: SESSION, slot_index: 0, content_type: 'image/png', size_bytes: 500 };
  const signed = {
    attempt_id: OTHER,
    transport: 'put',
    expires_at: '2026-10-06T12:20:00.000Z',
    upload_url:
      'https://media.socialneuron.com/_upload/synthetic.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  };

  it('uses the same canonical validation for REST create, sign and finalize', async () => {
    vi.mocked(resolveProjectStrict).mockResolvedValue({ projectId: PROJECT });
    edge.mockResolvedValueOnce({ data: createReply(), error: null });
    expect(
      (await executeUploadSessionAction('create', { slots: [{ label: 'Slide 1', kind: 'image' }] }))
        .isError
    ).toBe(false);
    edge.mockResolvedValueOnce({ data: signed, error: null });
    expect((await executeUploadSessionAction('sign', args)).isError).toBe(false);
    expect(edge).toHaveBeenLastCalledWith(
      'mcp-data',
      expect.objectContaining({
        action: 'upload-session-sign',
        project_id: PROJECT,
      }),
      expect.objectContaining({ redirect: 'error' })
    );
    edge.mockResolvedValueOnce({ data: session('completed', [makeSlot(0, true)]), error: null });
    expect(
      (
        await executeUploadSessionAction('finalize', {
          session_id: SESSION,
          slot_index: 0,
          attempt_id: OTHER,
        })
      ).isError
    ).toBe(false);
    expect(edge).toHaveBeenLastCalledWith(
      'mcp-data',
      expect.objectContaining({
        action: 'upload-session-finalize',
        project_id: PROJECT,
      }),
      expect.objectContaining({ redirect: 'error' })
    );
  });

  it('returns only media-domain capabilities from the owned session action', async () => {
    edge.mockResolvedValueOnce({ data: signed, error: null });
    const result = await handler('create_upload_url')(args);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual(signed);
    expect(edge).toHaveBeenCalledWith(
      'mcp-data',
      { action: 'upload-session-sign', ...args },
      expect.objectContaining({ skipProjectIdEnrichment: true, timeoutMs: 10000 })
    );
  });
  it('accepts PostgreSQL offset timestamps in signed capability responses', async () => {
    const data = { ...signed, expires_at: '2026-10-06T12:20:00.000+00:00' };
    edge.mockResolvedValueOnce({ data, error: null });
    const result = await handler('create_upload_url')(args);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual(data);
  });
  it('rejects R2 fallback, missing URLs and mismatched refreshed attempts', async () => {
    for (const data of [
      { ...signed, upload_url: 'https://bucket.r2.cloudflarestorage.com/key' },
      { ...signed, upload_url: undefined },
      { ...signed, attempt_id: PROJECT },
    ]) {
      edge.mockResolvedValueOnce({ data, error: null });
      expect((await handler('create_upload_url')({ ...args, attempt_id: OTHER })).isError).toBe(
        true
      );
    }
  });
  it('returns a bounded multipart batch and rejects duplicate/out-of-plan parts', async () => {
    const data = {
      attempt_id: OTHER,
      transport: 'multipart',
      expires_at: signed.expires_at,
      part_size: 8388608,
      total_parts: 2,
      parts: [
        { part_number: 1, upload_url: signed.upload_url, size_bytes: 8388608 },
        { part_number: 2, upload_url: signed.upload_url, size_bytes: 500 },
      ],
      uploaded_parts: [],
    };
    edge.mockResolvedValueOnce({ data, error: null });
    expect(
      (
        await handler('create_upload_url')({
          ...args,
          size_bytes: 8389108,
          attempt_id: OTHER,
          part_numbers: [1, 2],
        })
      ).isError
    ).toBe(false);
    for (const parts of [[data.parts[0], data.parts[0]], [{ ...data.parts[0], part_number: 3 }]]) {
      edge.mockResolvedValueOnce({ data: { ...data, parts }, error: null });
      expect((await handler('create_upload_url')(args)).isError).toBe(true);
    }
  });
  it('refuses a substituted requested part set or incorrect declared byte plan', async () => {
    const url = signed.upload_url;
    const data = {
      attempt_id: OTHER,
      transport: 'multipart',
      expires_at: signed.expires_at,
      part_size: 8388608,
      total_parts: 2,
      parts: [{ part_number: 1, upload_url: url, size_bytes: 8388608 }],
      uploaded_parts: [],
    };
    edge.mockResolvedValueOnce({ data, error: null });
    expect(
      (
        await handler('create_upload_url')({
          ...args,
          size_bytes: 8389108,
          attempt_id: OTHER,
          part_numbers: [2],
        })
      ).isError
    ).toBe(true);
    edge.mockResolvedValueOnce({
      data: { ...data, parts: [{ part_number: 2, upload_url: url, size_bytes: 499 }] },
      error: null,
    });
    expect(
      (
        await handler('create_upload_url')({
          ...args,
          size_bytes: 8389108,
          attempt_id: OTHER,
          part_numbers: [2],
        })
      ).isError
    ).toBe(true);
    edge.mockResolvedValueOnce({
      data: {
        ...data,
        parts: [{ part_number: 2, upload_url: url, size_bytes: 500 }],
        uploaded_parts: [{ part_number: 1, etag: 'synthetic', size_bytes: 1 }],
      },
      error: null,
    });
    expect(
      (
        await handler('create_upload_url')({
          ...args,
          size_bytes: 8389108,
          attempt_id: OTHER,
          part_numbers: [2],
        })
      ).isError
    ).toBe(true);
  });

  it.each([
    'not-a-url',
    'https://media.socialneuron.com/unrelated',
    'https://attacker.r2.cloudflarestorage.com/key?X-Amz-Signature=secret',
    'http://media.socialneuron.com/_upload/synthetic.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    signed.upload_url + '?extra=1',
    signed.upload_url + '#extra',
    signed.upload_url.replace('https://', 'https://account@'),
  ])('refuses noncanonical capability URL %s', async upload_url => {
    edge.mockResolvedValueOnce({ data: { ...signed, upload_url }, error: null });
    expect((await handler('create_upload_url')(args)).isError).toBe(true);
  });

  it('refuses invalid part refresh input without signing', async () => {
    expect((await handler('create_upload_url')({ ...args, part_numbers: [1] })).isError).toBe(true);
    expect(
      (await handler('create_upload_url')({ ...args, attempt_id: OTHER, part_numbers: [1, 1] }))
        .isError
    ).toBe(true);
    expect(edge).not.toHaveBeenCalled();
  });
  it('finalizes the current attempt and preserves repeatable completed status', async () => {
    edge.mockResolvedValue({ data: session('completed', [makeSlot(0, true)]), error: null });
    const input = { session_id: SESSION, slot_index: 0, attempt_id: OTHER };
    const first = await handler('complete_upload_session')(input);
    const repeated = await handler('complete_upload_session')(input);
    expect(first.structuredContent).toEqual(repeated.structuredContent);
    expect(first.structuredContent.status).toBe('completed');
    expect(edge).toHaveBeenCalledWith(
      'mcp-data',
      { action: 'upload-session-finalize', ...input },
      expect.objectContaining({ skipProjectIdEnrichment: true })
    );
  });
});
