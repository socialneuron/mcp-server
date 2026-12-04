import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { ROOT_REDIRECT_TARGET, rootRedirect } from './root-redirect.js';

async function withApp<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.get('/', rootRedirect);
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({ ok: true });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(r => server.close(r));
  }
}

describe('GET / front door redirect', () => {
  it('targets the public developer page', () => {
    expect(ROOT_REDIRECT_TARGET).toBe('https://socialneuron.com/for-developers');
  });

  it('301s GET / to the developer page', async () => {
    await withApp(async base => {
      const res = await fetch(`${base}/`, { redirect: 'manual' });
      expect(res.status).toBe(301);
      expect(res.headers.get('location')).toBe('https://socialneuron.com/for-developers');
    });
  });

  it('301s HEAD / too', async () => {
    await withApp(async base => {
      const res = await fetch(`${base}/`, { method: 'HEAD', redirect: 'manual' });
      expect(res.status).toBe(301);
      expect(res.headers.get('location')).toBe('https://socialneuron.com/for-developers');
    });
  });

  it('does not shadow sibling routes', async () => {
    await withApp(async base => {
      const health = await fetch(`${base}/health`, { redirect: 'manual' });
      expect(health.status).toBe(200);
      const meta = await fetch(`${base}/.well-known/oauth-authorization-server`, {
        redirect: 'manual',
      });
      expect(meta.status).toBe(200);
    });
  });

  it('is wired into http.ts as an exact-path GET / route', () => {
    const src = readFileSync(fileURLToPath(new URL('../http.ts', import.meta.url)), 'utf8');
    expect(src).toContain("app.get('/', rootRedirect);");
  });
});
