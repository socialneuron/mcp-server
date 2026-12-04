import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startSseKeepalive } from './sse-keepalive.js';

function response() {
  return Object.assign(new EventEmitter(), {
    headersSent: true,
    destroyed: false,
    writableEnded: false,
    writableFinished: false,
    writableNeedDrain: false,
    socket: { destroyed: false, writable: true },
    getHeader: () => 'text/event-stream',
    write: vi.fn((_chunk?: string) => true),
  });
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe('SSE keepalive', () => {
  it('defaults to a 25 second production interval', () => {
    vi.stubEnv('MCP_SSE_KEEPALIVE_MS', '');
    delete process.env.MCP_SSE_KEEPALIVE_MS;
    vi.useFakeTimers();
    const res = response();
    const write = res.write;
    const stop = startSseKeepalive(res as unknown as ServerResponse);
    vi.advanceTimersByTime(24_999);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(write).toHaveBeenCalledWith(': keepalive\n\n');
    stop();
  });
  it('emits complete comments only after headers', () => {
    vi.useFakeTimers();
    const res = response();
    res.headersSent = false;
    const write = res.write;
    const stop = startSseKeepalive(res as unknown as ServerResponse, 25);
    vi.advanceTimersByTime(25);
    expect(write).not.toHaveBeenCalled();
    res.headersSent = true;
    vi.advanceTimersByTime(25);
    expect(write).toHaveBeenCalledWith(': keepalive\n\n');
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('waits for a complete SDK frame and skips backpressure', () => {
    vi.useFakeTimers();
    const res = response();
    const write = res.write;
    startSseKeepalive(res as unknown as ServerResponse, 25);
    res.write('data: {');
    vi.advanceTimersByTime(25);
    expect(write).toHaveBeenCalledTimes(1);
    res.write('}\n\n');
    res.writableNeedDrain = true;
    vi.advanceTimersByTime(25);
    expect(write).toHaveBeenCalledTimes(2);
    res.writableNeedDrain = false;
    vi.advanceTimersByTime(25);
    expect(write).toHaveBeenLastCalledWith(': keepalive\n\n');
    res.emit('close');
  });
  it.each(['close', 'finish', 'error'])('cleans up on %s', event => {
    vi.useFakeTimers();
    const res = response();
    const write = res.write;
    startSseKeepalive(res as unknown as ServerResponse, 25);
    res.emit(event);
    expect(vi.getTimerCount()).toBe(0);
    expect(res.write).toBe(write);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('finish')).toBe(0);
    expect(res.listenerCount('error')).toBe(0);
  });
  it.each(['destroyed', 'writableEnded'] as const)('stops when %s', state => {
    vi.useFakeTimers();
    const res = response();
    const write = res.write;
    startSseKeepalive(res as unknown as ServerResponse, 25);
    res[state] = true;
    vi.advanceTimersByTime(25);
    expect(write).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['close', 'aborted'] as const)('cleans up when req emits %s', event => {
    vi.useFakeTimers();
    const res = response();
    const req = Object.assign(new EventEmitter(), { destroyed: false });
    startSseKeepalive(res as unknown as ServerResponse, 25, req as unknown as IncomingMessage);
    req.emit(event);
    expect(vi.getTimerCount()).toBe(0);
    expect(req.listenerCount('close')).toBe(0);
    expect(req.listenerCount('aborted')).toBe(0);
  });
  it('stops without writing when underlying socket is destroyed', () => {
    vi.useFakeTimers();
    const res = response();
    const write = res.write;
    startSseKeepalive(res as unknown as ServerResponse, 25);
    res.socket.destroyed = true;
    vi.advanceTimersByTime(25);
    expect(write).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
