import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { createToolProfileMiddleware, TOOL_PROFILE_HEADER } from './request-tool-profile.js';
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(s => new Promise<void>((resolve, reject) => s.close(e => (e ? reject(e) : resolve()))))
  );
});
async function start(deployment: 'full' | 'anthropic-directory' = 'full') {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('Vary', 'Origin');
    next();
  });
  app.use(
    createToolProfileMiddleware(deployment, id =>
      id === 'review-session' ? 'openai-review' : undefined
    )
  );
  app.use((_req, res) => res.json({ profile: res.locals.toolProfile }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>(resolve => server.on('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no listener');
  return `http://127.0.0.1:${address.port}`;
}
describe('request tool profile binding', () => {
  it('varies headerless cache entries by session before any session-bound request', async () => {
    const response = await fetch(await start());
    expect(response.headers.get('vary')).toContain('Mcp-Session-Id');
  });
  it('defaults to the submission surface and varies by both profile inputs without losing Origin', async () => {
    const url = await start();
    const headerless = await fetch(url);
    expect(await headerless.json()).toEqual({ profile: 'openai-review' });
    expect(headerless.headers.get('vary')).toContain('Mcp-Session-Id');
    expect(await (await fetch(url, { headers: { [TOOL_PROFILE_HEADER]: 'full' } })).json()).toEqual(
      { profile: 'full' }
    );
    const response = await fetch(url, { headers: { [TOOL_PROFILE_HEADER]: 'openai-review' } });
    expect(await response.json()).toEqual({ profile: 'openai-review' });
    expect(response.headers.get('vary')).toContain('Origin');
    expect(response.headers.get('vary')).toContain(TOOL_PROFILE_HEADER);
  });
  it.each(['POST', 'GET', 'DELETE'])(
    'binds %s sessions before listing and rejects explicit mismatch',
    async method => {
      const url = await start();
      const headers = { 'Mcp-Session-Id': 'review-session' };
      const sessionResponse = await fetch(url, { method, headers });
      expect(sessionResponse.headers.get('cache-control')).toBe('no-store');
      expect(await (await fetch(url, { method, headers })).json()).toEqual({
        profile: 'openai-review',
      });
      expect(
        (await fetch(url, { method, headers: { ...headers, [TOOL_PROFILE_HEADER]: 'full' } }))
          .status
      ).toBe(400);
    }
  );
  it.each(['unknown', 'full, openai-review', ''])(
    'rejects invalid selection %j instead of widening',
    async profile => {
      const url = await start();
      expect((await fetch(url, { headers: { [TOOL_PROFILE_HEADER]: profile } })).status).toBe(400);
    }
  );
  it('does not widen a restricted deployment', async () => {
    const url = await start('anthropic-directory');
    expect((await fetch(url, { headers: { [TOOL_PROFILE_HEADER]: 'full' } })).status).toBe(400);
    expect((await fetch(url, { headers: { [TOOL_PROFILE_HEADER]: 'openai-review' } })).status).toBe(
      400
    );
    expect(await (await fetch(url)).json()).toEqual({ profile: 'anthropic-directory' });
  });
});
