import type { IncomingMessage, ServerResponse } from 'node:http';

/** Response-owned timer: never updates the MCP session's RPC activity. */
export function startSseKeepalive(
  res: ServerResponse,
  intervalMs = Number(process.env.MCP_SSE_KEEPALIVE_MS ?? 25_000),
  req?: IncomingMessage
): () => void {
  const delay = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 25_000;
  const originalWrite = res.write;
  let boundary = true;
  let tail = '';
  // Hono pipes the SDK ReadableStream into this response. Observe complete
  // frames rather than injecting a comment into a possibly partial SDK event.
  const trackedWrite = function (...args: Parameters<typeof res.write>) {
    const chunk = args[0];
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (text.length) {
      tail = (tail + text).slice(-4);
      boundary = tail.endsWith('\n\n') || tail.endsWith('\r\n\r\n');
    }
    return originalWrite.apply(res, args);
  } as typeof res.write;
  res.write = trackedWrite;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (res.write === trackedWrite) res.write = originalWrite;
    for (const event of ['close', 'finish', 'error']) res.removeListener(event, stop);
    if (req) {
      for (const event of ['close', 'aborted']) req.removeListener(event, stop);
    }
  };
  const timer = setInterval(() => {
    const socket = res.socket;
    if (
      res.destroyed ||
      res.writableEnded ||
      res.writableFinished ||
      req?.destroyed ||
      (socket && (socket.destroyed || !socket.writable))
    ) {
      return stop();
    }
    if (!res.headersSent || !boundary || res.writableNeedDrain) return;
    if (!String(res.getHeader('content-type') ?? '').includes('text/event-stream')) return;
    try {
      res.write(': keepalive\n\n');
    } catch {
      stop();
    }
  }, delay);
  timer.unref();
  for (const event of ['close', 'finish', 'error']) res.once(event, stop);
  if (req) {
    for (const event of ['close', 'aborted']) req.once(event, stop);
  }
  return stop;
}
