import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { gunzipSync } from 'node:zlib';
import * as Sentry from '@sentry/node';
import { expect, it, vi } from 'vitest';
import { initSentry, shutdownSentry } from './sentry.js';

it('scrubs queries and sensitive attributes from real streamed SDK envelopes', async () => {
  const envelopes: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith('/api/1/envelope/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      envelopes.push(
        (request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString()
      );
    }
    response.end('ok');
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing ingest port');
    const origin = `http://127.0.0.1:${address.port}`;
    vi.stubEnv('SENTRY_DSN', `http://test@127.0.0.1:${address.port}/1`);
    vi.stubEnv('SENTRY_ENVIRONMENT', 'test');
    vi.stubEnv('DO_NOT_TRACK', undefined);
    vi.stubEnv('SOCIALNEURON_NO_TELEMETRY', undefined);
    await initSentry();

    const oauthPath = '/oauth-probe?code=probe_secret_value&state=x';
    const mcpPath = '/mcp?scope=mcp:full';
    await Sentry.startSpan(
      {
        name: `GET ${oauthPath}`,
        attributes: {
          'url.full': `${origin}${oauthPath}#probe_fragment`,
          'http.query': 'code=probe_secret_value&state=x',
          'http.url': `${origin}${mcpPath}`,
          'span.description': 'redirect callback?token=probe_token',
          'http.request.header.authorization': ['probe_header'],
          'oauth.code': 'probe_oauth_attribute',
        },
      },
      async () => {
        for (const path of [oauthPath, mcpPath]) {
          await new Promise<void>((resolve, reject) => {
            get(`${origin}${path}`, response => {
              response.resume();
              response.on('end', resolve);
              response.on('error', reject);
            }).on('error', reject);
          });
        }
      }
    );
    expect(await Sentry.flush(2000)).toBe(true);

    const received = envelopes.join('\n');
    const lines = received.split('\n');
    const spans = lines.flatMap((line, index) =>
      line.includes('application/vnd.sentry.items.span.v2+json')
        ? (JSON.parse(lines[index + 1]).items as {
            name: string;
            attributes: Record<string, { value: unknown }>;
          }[])
        : []
    );
    const requestUrls = spans
      .filter(span => span.attributes['sentry.op']?.value === 'http.server')
      .map(span => span.attributes['url.full']?.value);
    expect(requestUrls).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/oauth-probe'),
        expect.stringContaining('/mcp'),
      ])
    );
    const leaks = [
      'code=',
      'state=',
      'scope=',
      'token=',
      'probe_secret_value',
      'mcp:full',
      'probe_fragment',
      'probe_token',
      'probe_header',
      'probe_oauth_attribute',
    ].filter(marker => received.includes(marker));
    console.info(
      `Sentry sink: ${envelopes.length} envelopes, ${spans.length} streamed spans, ${leaks.length} leaked fixture markers`
    );
    expect(leaks).toEqual([]);
    expect(spans.find(span => span.name === 'GET /oauth-probe')?.attributes).toMatchObject({
      'span.description': { value: 'redirect callback' },
      'http.query': { value: '[REDACTED]' },
    });
    for (const span of spans) {
      const segmentId = span.attributes['sentry.segment.id']?.value;
      if (segmentId !== undefined) {
        expect(segmentId).toMatch(/^[0-9a-f]{16}$/i);
      }
    }
  } finally {
    await shutdownSentry();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllEnvs();
  }
});
