import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { validateApiKey } from '../auth/api-keys.js';
import { callEdgeFunction } from './edge-function.js';
import { getSupabaseUrl } from './supabase.js';

// test-setup.ts replaces this module for every other test.
vi.unmock('./edge-function.js');

const servers: Server[] = [];
async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler as never);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) server.close();
});

it.each([
  ['sign-in check', () => validateApiKey('snk_test_fixture')],
  ['tool call', () => callEdgeFunction('mcp-data', { action: 'credit-balance' })],
])('does not follow a redirect with a key: %s', async (_name, send) => {
  const reached = vi.fn();
  const other = await listen((_request, response) => {
    reached();
    response.end('{}');
  });
  let asked = 0;
  const first = await listen((request, response) => {
    asked += 1;
    request.resume();
    response.writeHead(307, { location: `${other}/elsewhere` }).end();
  });
  vi.stubEnv('SOCIALNEURON_API_KEY', 'snk_test_fixture');
  vi.stubEnv('SUPABASE_ANON_KEY', 'fixture');
  vi.mocked(getSupabaseUrl).mockReturnValue(first);
  await send();
  expect(asked).toBeGreaterThan(0);
  expect(reached).not.toHaveBeenCalled();
});
