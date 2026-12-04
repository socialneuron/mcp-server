import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callEdgeFunction, type EdgeFailure } from '../lib/edge-function.js';
import { checkRateLimit } from '../lib/rate-limit.js';
import { getDefaultUserId, resolveProjectStrict } from '../lib/supabase.js';
import { toolError } from '../lib/tool-error.js';
import {
  acquireWait,
  createWaitWindow,
  isTransientFailure,
  MAX_CONCURRENT_WAITS_PER_USER,
  pausePoll,
} from '../lib/long-poll.js';

const kind = z.enum(['image', 'video', 'audio']);
const byteSize = z
  .number()
  .int()
  .positive()
  .max(500 * 1024 * 1024);
const slotDefinition = z.object({
  label: z.string().trim().min(1).max(120),
  kind,
  max_bytes: byteSize.optional(),
});
const slotSchema = z.object({
  index: z.number().int().min(0).max(9),
  label: z.string().min(1).max(120),
  kind,
  max_bytes: byteSize,
  status: z.enum(['empty', 'uploading', 'verifying', 'ready', 'rejected']),
  size_bytes: byteSize.nullable(),
  content_type: z.string().min(1).max(120).nullable(),
  r2_key: z.string().min(1).max(1024).optional(),
  content_history_id: z.string().uuid().optional(),
  error: z
    .string()
    .regex(/^[A-Z0-9_]+$/i)
    .max(100)
    .optional(),
});
const sessionShape = {
  session_id: z.string().uuid(),
  project_id: z.string().uuid(),
  expires_at: z.string().datetime({ offset: true }),
  status: z.enum(['open', 'completed', 'expired', 'cancelled']),
  slots: z.array(slotSchema).min(1).max(10),
};
const sessionSchema = z.object(sessionShape).superRefine((session, ctx) => {
  const ordered = [...session.slots].sort((a, b) => a.index - b.index);
  if (ordered.some((slot, index) => slot.index !== index)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid slot order' });
  }
  for (const slot of ordered) {
    const hasKeys = slot.r2_key !== undefined || slot.content_history_id !== undefined;
    if (
      (slot.status !== 'ready' && hasKeys) ||
      (slot.status === 'ready' &&
        (!slot.r2_key ||
          !slot.content_history_id ||
          !slot.content_type ||
          slot.size_bytes === null)) ||
      (slot.size_bytes !== null && slot.size_bytes > slot.max_bytes)
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid slot result' });
    }
  }
  if (session.status === 'completed' && ordered.some(slot => slot.status !== 'ready')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Incomplete upload' });
  }
});
type UploadSession = z.infer<typeof sessionSchema>;
const reference = {
  session_id: z.string().uuid().describe('Upload session returned by request_upload_session.'),
  project_id: z
    .string()
    .uuid()
    .optional()
    .describe('Optional project attestation; must match the session.'),
};
const putUrl = z
  .string()
  .url()
  .refine(value => {
    try {
      const url = new URL(value);
      return (
        url.origin === 'https://media.socialneuron.com' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /^\/_upload\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(url.pathname)
      );
    } catch {
      return false;
    }
  }, 'Expected the Social Neuron media upload endpoint');
const signedShape = {
  attempt_id: z.string().uuid(),
  transport: z.enum(['put', 'multipart']),
  expires_at: z.string().datetime({ offset: true }),
  upload_url: putUrl.optional(),
  part_size: z.literal(8 * 1024 * 1024).optional(),
  total_parts: z.number().int().min(1).max(63).optional(),
  parts: z
    .array(
      z.object({
        part_number: z.number().int().min(1).max(63),
        upload_url: putUrl,
        size_bytes: z
          .number()
          .int()
          .positive()
          .max(8 * 1024 * 1024),
      })
    )
    .max(20)
    .optional(),
  uploaded_parts: z
    .array(
      z.object({
        part_number: z.number().int().min(1).max(63),
        etag: z.string().min(1).max(200),
        size_bytes: z
          .number()
          .int()
          .positive()
          .max(8 * 1024 * 1024),
      })
    )
    .max(63)
    .optional(),
};
const signedSchema = z.object(signedShape).superRefine((data, ctx) => {
  if (
    data.transport === 'put'
      ? !data.upload_url
      : !data.part_size || !data.total_parts || !data.parts?.length
  ) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Incomplete signed upload' });
  }
  const parts = data.parts ?? [];
  if (
    new Set(parts.map(part => part.part_number)).size !== parts.length ||
    parts.some(part => part.part_number > (data.total_parts ?? 0))
  ) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid part inventory' });
  }
});

function success<T extends Record<string, unknown>>(structuredContent: T) {
  return {
    isError: false,
    structuredContent,
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
  };
}
function invalidResponse() {
  return toolError(
    'upstream_error',
    'The upload service returned an invalid response. No upload result was accepted.'
  );
}
function backendError(failure?: EdgeFailure) {
  if (failure?.kind === 'http') {
    if (failure.code === 'upload_session_disabled') {
      return toolError('permission_denied', 'Uploads are not available on this account yet.');
    }
    if (failure.status === 401 || failure.status === 403) {
      return toolError(
        'permission_denied',
        'This upload action is not permitted. Check the connected account and project.'
      );
    }
    if (failure.status === 404)
      return toolError('not_found', 'Upload session not found for this account.');
    if (failure.status === 429)
      return toolError('rate_limited', 'Upload requests are temporarily limited. Retry later.');
    if (failure.status >= 400 && failure.status < 500 && failure.status !== 408) {
      return toolError(
        'validation_error',
        'The upload request cannot be completed. Check the session, file and current upload attempt.',
        {
          details: {
            ...(failure.code && /^[A-Za-z0-9_]{1,100}$/.test(failure.code)
              ? { code: failure.code }
              : {}),
          },
        }
      );
    }
  }
  return toolError(
    'upstream_error',
    'The upload service could not complete this request. Retry the same session later.'
  );
}
function parseSession(data: unknown, id?: string, project?: string): UploadSession | null {
  const parsed = sessionSchema.safeParse(data);
  if (
    !parsed.success ||
    (id && parsed.data.session_id !== id) ||
    (project && parsed.data.project_id !== project)
  )
    return null;
  return { ...parsed.data, slots: [...parsed.data.slots].sort((a, b) => a.index - b.index) };
}
async function allowed(toolName: string, category: 'read' | 'posting') {
  const userId = await getDefaultUserId();
  const rate = checkRateLimit(category, toolName + ':' + userId);
  return {
    userId,
    error: rate.allowed
      ? null
      : toolError('rate_limited', 'Too many upload requests. Retry later.'),
  };
}
function hint(session: UploadSession) {
  const r2_keys = session.slots.map(slot => slot.r2_key!);
  return {
    r2_keys,
    ...(session.slots.length >= 2 && session.slots.every(slot => slot.kind !== 'audio')
      ? { media_type: 'CAROUSEL_ALBUM' as const }
      : {}),
  };
}

const createInputShape = {
  project_id: z
    .string()
    .uuid()
    .optional()
    .describe('Project to own these files; required when multiple projects are accessible.'),
  slots: z.array(slotDefinition).min(1).max(10).describe('Ordered image, video or audio slots.'),
  ttl_minutes: z
    .number()
    .int()
    .min(1)
    .max(30)
    .optional()
    .describe('Session lifetime, at most 30 minutes; default 20.'),
  request_id: z
    .string()
    .uuid()
    .optional()
    .describe('Reuse this ID when retrying the same creation request.'),
};
const createInputSchema = z.object(createInputShape);
async function createUploadSession(
  { project_id, slots, ttl_minutes, request_id }: z.infer<typeof createInputSchema>,
  extra?: { signal?: AbortSignal }
) {
  const rate = await allowed('request_upload_session', 'posting');
  if (rate.error) return rate.error;
  const project = await resolveProjectStrict(project_id);
  if (!project.projectId)
    return toolError('validation_error', 'Choose a project before requesting an upload session.');
  const reply = await callEdgeFunction<unknown>(
    'mcp-data',
    {
      action: 'upload-session-create',
      project_id: project.projectId,
      projectId: project.projectId,
      slots,
      ...(ttl_minutes !== undefined ? { ttl_minutes } : {}),
      ...(request_id ? { request_id } : {}),
    },
    { timeoutMs: 10000, signal: extra?.signal, redirect: 'error' }
  );
  if (reply.error) return backendError(reply.failure);
  const session = parseSession(reply.data, undefined, project.projectId);
  const link = z.object({ upload_url: z.string().url() }).safeParse(reply.data);
  if (!session || !link.success) return invalidResponse();
  const url = new URL(link.data.upload_url);
  if (
    url.origin !== 'https://socialneuron.com' ||
    url.username ||
    url.password ||
    url.pathname !== '/upload-session/' + session.session_id ||
    url.search ||
    url.hash ||
    session.slots.length !== slots.length ||
    session.slots.some(
      (slot, index) => slot.label !== slots[index].label || slot.kind !== slots[index].kind
    )
  )
    return invalidResponse();
  return success({
    ...session,
    upload_url: link.data.upload_url,
    next_step:
      'Open upload_url while signed in to the same account, complete the uploads, then call wait_for_upload with this session_id.',
  });
}

const signInputShape = {
  ...reference,
  slot_index: z.number().int().min(0).max(9),
  content_type: z
    .string()
    .min(1)
    .max(120)
    .describe('Actual file MIME type; the server validates uploaded bytes.'),
  size_bytes: byteSize.describe('Actual file length in bytes.'),
  request_id: z.string().uuid().optional(),
  attempt_id: z
    .string()
    .uuid()
    .optional()
    .describe('Existing upload attempt when requesting another part batch.'),
  part_numbers: z.array(z.number().int().min(1).max(10000)).min(1).max(20).optional(),
};
const signInputSchema = z.object(signInputShape);
async function signUploadSession(
  args: z.infer<typeof signInputSchema>,
  extra?: { signal?: AbortSignal }
) {
  const rate = await allowed('create_upload_url', 'posting');
  if (rate.error) return rate.error;
  if (
    args.part_numbers &&
    (!args.attempt_id || new Set(args.part_numbers).size !== args.part_numbers.length)
  ) {
    return toolError(
      'validation_error',
      'Part numbers must be unique and refer to an existing upload attempt.'
    );
  }
  const reply = await callEdgeFunction<unknown>(
    'mcp-data',
    { action: 'upload-session-sign', ...args },
    { timeoutMs: 10000, skipProjectIdEnrichment: true, signal: extra?.signal, redirect: 'error' }
  );
  if (reply.error) return backendError(reply.failure);
  const parsed = signedSchema.safeParse(reply.data);
  if (!parsed.success || (args.attempt_id && parsed.data.attempt_id !== args.attempt_id))
    return invalidResponse();
  const signed = parsed.data;
  if (signed.transport === 'multipart') {
    const partSize = 8 * 1024 * 1024;
    const total = Math.ceil(args.size_bytes / partSize);
    const expected =
      args.part_numbers ?? Array.from({ length: Math.min(total, 20) }, (_, index) => index + 1);
    const parts = signed.parts ?? [];
    const uploaded = signed.uploaded_parts ?? [];
    const validPart = (part: { part_number: number; size_bytes: number }) =>
      part.part_number <= total &&
      part.size_bytes === Math.min(partSize, args.size_bytes - (part.part_number - 1) * partSize);
    if (
      signed.total_parts !== total ||
      parts.length !== expected.length ||
      parts.some(part => !expected.includes(part.part_number) || !validPart(part)) ||
      new Set(uploaded.map(part => part.part_number)).size !== uploaded.length ||
      uploaded.some(part => !validPart(part))
    )
      return invalidResponse();
  } else if (
    args.part_numbers ||
    signed.parts ||
    signed.part_size ||
    signed.total_parts ||
    signed.uploaded_parts
  ) {
    return invalidResponse();
  }
  return success(signed);
}

const finalizeInputShape = {
  ...reference,
  slot_index: z.number().int().min(0).max(9),
  attempt_id: z.string().uuid(),
};
const finalizeInputSchema = z.object(finalizeInputShape);
async function finalizeUploadSession(
  args: z.infer<typeof finalizeInputSchema>,
  extra?: { signal?: AbortSignal }
) {
  const rate = await allowed('complete_upload_session', 'posting');
  if (rate.error) return rate.error;
  const reply = await callEdgeFunction<unknown>(
    'mcp-data',
    { action: 'upload-session-finalize', ...args },
    { timeoutMs: 30000, skipProjectIdEnrichment: true, signal: extra?.signal, redirect: 'error' }
  );
  if (reply.error) return backendError(reply.failure);
  const session = parseSession(reply.data, args.session_id, args.project_id);
  return session ? success(session) : invalidResponse();
}

/** Thin REST adapters share the tool validation and response allowlists. */
export async function executeUploadSessionAction(
  action: 'create' | 'get' | 'sign' | 'finalize',
  input: unknown,
  signal?: AbortSignal
) {
  const schema =
    action === 'create'
      ? createInputSchema
      : action === 'sign'
        ? signInputSchema
        : action === 'finalize'
          ? finalizeInputSchema
          : z.object(reference);
  const parsed = schema.safeParse(input);
  if (!parsed.success) return toolError('validation_error', 'Invalid upload session request.');
  if (action === 'create')
    return createUploadSession(createInputSchema.parse(parsed.data), { signal });
  const project = await resolveProjectStrict(parsed.data.project_id);
  if (!project.projectId)
    return toolError('validation_error', 'Choose a project before accessing an upload session.');
  const args = { ...parsed.data, project_id: project.projectId };
  if (action === 'sign') return signUploadSession(signInputSchema.parse(args), { signal });
  if (action === 'finalize')
    return finalizeUploadSession(finalizeInputSchema.parse(args), { signal });
  const referenceArgs = z.object(reference).parse(args);
  const rate = await allowed('upload-session-status', 'read');
  if (rate.error) return rate.error;
  const reply = await callEdgeFunction<unknown>(
    'mcp-data',
    {
      action: 'upload-session-status',
      ...referenceArgs,
    },
    { timeoutMs: 10000, skipProjectIdEnrichment: true, signal, redirect: 'error' }
  );
  if (reply.error) return backendError(reply.failure);
  const session = parseSession(reply.data, referenceArgs.session_id, project.projectId);
  return session ? success(session) : invalidResponse();
}

export function registerUploadSessionTools(
  server: McpServer,
  options: { appsAvailable?: boolean } = {}
): void {
  server.registerTool(
    'request_upload_session',
    {
      ...(options.appsAvailable !== false
        ? {
            _meta: {
              ui: { resourceUri: 'ui://upload-session/v1/mcp-app.html' },
              'ui/resourceUri': 'ui://upload-session/v1/mcp-app.html',
            },
          }
        : {}),
      description:
        'Request a short-lived upload session for 1–10 files. Returns a browser link the user opens while signed in to Social Neuron. File bytes never pass through the chat. After the user completes the upload, call wait_for_upload. Available accounts can also use create_upload_url to upload directly.',
      inputSchema: createInputShape,
      outputSchema: { ...sessionShape, upload_url: z.string().url(), next_step: z.string() },
    },
    createUploadSession
  );

  server.registerTool(
    'wait_for_upload',
    {
      description:
        'Wait for every file in an upload session to be verified and completed. Returns durable media keys in slot order, ready for schedule_post. A timeout is safe to retry with the same session; it does not create, consume or cancel the session.',
      inputSchema: {
        ...reference,
        timeout_s: z
          .number()
          .int()
          .min(5)
          .max(600)
          .optional()
          .describe('Maximum wait in seconds; default 120.'),
        poll_interval_s: z
          .number()
          .int()
          .min(2)
          .max(30)
          .optional()
          .describe('Status poll interval in seconds; default 5.'),
      },
      outputSchema: {
        ...sessionShape,
        schedule_post_hint: z.object({
          r2_keys: z.array(z.string()).min(1).max(10),
          media_type: z.literal('CAROUSEL_ALBUM').optional(),
        }),
      },
    },
    async ({ session_id, project_id, timeout_s, poll_interval_s }, extra) => {
      const window = createWaitWindow(Date.now() + (timeout_s ?? 120) * 1000, extra?.signal);
      let release: (() => void) | null = null;
      let slotsReady = 0;
      try {
        const rate = await allowed('wait_for_upload', 'read');
        if (rate.error) return rate.error;
        release = acquireWait(rate.userId);
        if (!release)
          return toolError(
            'rate_limited',
            'Too many concurrent waits (max ' +
              MAX_CONCURRENT_WAITS_PER_USER +
              '). Let an existing wait finish.'
          );
        while (window.remaining() > 0 && !window.signal.aborted) {
          const reply = await callEdgeFunction<unknown>(
            'mcp-data',
            {
              action: 'upload-session-status',
              session_id,
              ...(project_id ? { project_id } : {}),
            },
            {
              timeoutMs: Math.min(10000, window.remaining()),
              skipProjectIdEnrichment: true,
              signal: window.signal,
            }
          );
          if (window.remaining() <= 0 || window.signal.aborted) break;
          let retryDelay = (poll_interval_s ?? 5) * 1000;
          if (reply.error) {
            if (!isTransientFailure(reply.failure)) return backendError(reply.failure);
            if (reply.failure?.kind === 'http')
              retryDelay = Math.max(retryDelay, reply.failure.retryAfterMs ?? 0);
          } else {
            const session = parseSession(reply.data, session_id, project_id);
            if (!session) return invalidResponse();
            if (session.status === 'completed')
              return success({ ...session, schedule_post_hint: hint(session) });
            if (session.status === 'expired' || session.status === 'cancelled') {
              return toolError(
                'validation_error',
                'This upload session is ' + session.status + '. Request a new session.',
                { details: { session_id, status: session.status } }
              );
            }
            slotsReady = session.slots.filter(slot => slot.status === 'ready').length;
          }
          await pausePoll(Math.min(retryDelay, window.remaining()), window.signal);
        }
        if (extra?.signal?.aborted)
          return toolError('upstream_error', 'Upload wait cancelled. The session is unchanged.');
        return toolError(
          'upstream_error',
          'Upload wait timed out. Retry wait_for_upload with the same session_id.',
          { details: { timed_out: true, session_id, slots_ready: slotsReady } }
        );
      } finally {
        release?.();
        window.dispose();
      }
    }
  );

  server.registerTool(
    'create_upload_url',
    {
      description:
        'Create short-lived PUT upload URLs on the Social Neuron media domain for one session slot. Send file bytes directly to those URLs, never through a tool argument. Large video uploads return a bounded batch of multipart URLs; reuse attempt_id with part_numbers for later batches. The session finishes with complete_upload_session.',
      inputSchema: signInputShape,
      outputSchema: signedShape,
    },
    signUploadSession
  );

  server.registerTool(
    'complete_upload_session',
    {
      description:
        'Verify the uploaded bytes for one slot and record the result in Assets. Completes the session automatically when every slot is ready. Use the current attempt_id from create_upload_url; retries do not create duplicate assets. This tool does not publish or schedule.',
      inputSchema: finalizeInputShape,
      outputSchema: sessionShape,
    },
    finalizeUploadSession
  );
}
