import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { TEST_HOME, keyStore } = vi.hoisted(() => ({
  // null: no key store on this machine, so the credentials file is used.
  keyStore: {
    items: null as Record<string, string> | null,
    refusesNewKeys: false,
    refusesClear: false,
    outage: false,
  },
  TEST_HOME: `${process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? '/tmp'}/social-neuron-sign-in-key-test-${process.pid}`,
}));

vi.mock('node:os', () => ({ homedir: () => TEST_HOME, platform: () => 'linux' }));
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  execFileSync: (_command: string, args: string[], options: { input?: string }) => {
    const { items } = keyStore;
    if (!items) {
      throw Object.assign(new Error('keyring executable unavailable'), { code: 'ENOENT' });
    }
    if (keyStore.outage) throw new Error('keyring temporarily unavailable');
    const name = args[args.length - 1];
    if (args[0] === 'store') {
      if (keyStore.refusesNewKeys) throw new Error('store refused');
      items[name] = options.input ?? '';
    } else if (args[0] === 'lookup') {
      if (!items[name]) throw new Error('not found');
      return items[name];
    } else {
      if (keyStore.refusesClear) throw new Error('clear refused');
      delete items[name];
    }
    return '';
  },
}));
// The key store helper is only used from a path that root owns.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const helper = '/usr/bin/secret-tool';
  return {
    ...fs,
    lstatSync: (path: string) =>
      ['/usr', '/usr/bin', helper].includes(path)
        ? {
            uid: 0,
            mode: 0o755,
            isFile: () => path === helper,
            isDirectory: () => path !== helper,
          }
        : fs.lstatSync(path),
  };
});

// The shared test setup replaces this module; here its real address check matters.
vi.unmock('../lib/supabase.js');

import { deleteApiKey, loadApiKey, loadSignInKey, saveApiKey } from './credentials.js';
import { runLogoutCommand } from './commands.js';
import { saveNewSignInKey } from './setup.js';
import { revokeApiKey } from '../auth/api-keys.js';

const FIRST = 'snk_test_first_sign_in_1234567890';
const SECOND = 'snk_test_second_sign_in_1234567890';
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('the key a sign-in made', () => {
  const fetchMock = vi.fn();
  let consoleError: ReturnType<typeof vi.spyOn>;

  const configDir = join(TEST_HOME, '.config', 'social-neuron');
  const credsFile = join(configDir, 'credentials.json');
  const restorePermissions = () => {
    if (existsSync(configDir)) chmodSync(configDir, 0o700);
    if (existsSync(credsFile)) chmodSync(credsFile, 0o600);
  };

  beforeEach(() => {
    restorePermissions();
    rmSync(TEST_HOME, { recursive: true, force: true });
    keyStore.items = null;
    keyStore.refusesNewKeys = false;
    keyStore.refusesClear = false;
    keyStore.outage = false;
    vi.stubEnv('SOCIALNEURON_API_KEY', '');
    // The real address reader, pointed at a stand-in.
    vi.stubEnv('SOCIALNEURON_SUPABASE_URL', 'https://example.invalid');
    vi.stubEnv('SOCIALNEURON_PUBLISHABLE_KEY', 'public-key');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    restorePermissions();
    rmSync(TEST_HOME, { recursive: true, force: true });
  });

  it('is known as its own until it is cleared or a key is pasted over it', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    await expect(loadSignInKey()).resolves.toBe(FIRST);

    await saveApiKey(SECOND);
    await expect(loadApiKey()).resolves.toBe(SECOND);
    await expect(loadSignInKey()).resolves.toBeNull();

    await saveApiKey(FIRST, { fromSignIn: true });
    await deleteApiKey();
    await expect(loadSignInKey()).resolves.toBeNull();
    const file = join(TEST_HOME, '.config', 'social-neuron', 'credentials.json');
    expect(existsSync(file)).toBe(false);
  });

  it('is no longer its own once the same key is pasted in', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    await saveApiKey(FIRST);
    await expect(loadSignInKey()).resolves.toBeNull();
  });

  it('is cleared by logout even when the server address is not usable', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    vi.stubEnv('SOCIALNEURON_SUPABASE_URL', 'http://example.invalid');

    await runLogoutCommand();

    expect(fetchMock).not.toHaveBeenCalled();
    await expect(loadApiKey()).resolves.toBeNull();
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('could not be revoked');
  });

  it('is never the environment key', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    vi.stubEnv('SOCIALNEURON_API_KEY', SECOND);
    await expect(loadApiKey()).resolves.toBe(SECOND);
    await expect(loadSignInKey()).resolves.toBe(FIRST);
  });

  it('is revoked when the same machine signs in again, after the new key is stored', async () => {
    await saveNewSignInKey(FIRST);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async () => {
      expect(await loadApiKey()).toBe(SECOND);
      return reply(200, { success: true });
    });
    await saveNewSignInKey(SECOND);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://example.invalid/functions/v1/mcp-auth?action=revoke-by-token');
    expect(JSON.parse(init.body)).toEqual({ token: FIRST });
    await expect(loadSignInKey()).resolves.toBe(SECOND);
  });

  it('is revoked after a new sign-in when both are in the key store', async () => {
    keyStore.items = {};
    fetchMock.mockResolvedValue(reply(200, { success: true }));
    await saveNewSignInKey(FIRST);
    await saveNewSignInKey(SECOND);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ token: FIRST });
    await expect(loadApiKey()).resolves.toBe(SECOND);
  });

  it('is not revoked while the key store still returns it instead of the new key', async () => {
    keyStore.items = {};
    await saveNewSignInKey(FIRST);
    keyStore.refusesNewKeys = true;
    await saveNewSignInKey(SECOND);

    await expect(loadApiKey()).resolves.toBe(FIRST);
    expect(fetchMock).not.toHaveBeenCalled();
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('could not be revoked');
  });

  it('leaves a pasted key alone when the machine signs in', async () => {
    await saveApiKey(FIRST);
    await saveNewSignInKey(SECOND);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the new sign-in and says so when the old key could not be revoked', async () => {
    await saveNewSignInKey(FIRST);
    fetchMock.mockResolvedValue(reply(429, { error: 'rate limited' }));
    await saveNewSignInKey(SECOND);
    await expect(loadApiKey()).resolves.toBe(SECOND);
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('could not be revoked');
    expect(output).not.toContain(FIRST);
  });

  it('counts as revoked only when the server says so', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { success: true }));
    await expect(revokeApiKey(FIRST)).resolves.toBe(true);
    fetchMock.mockResolvedValueOnce(reply(200, {}));
    await expect(revokeApiKey(FIRST)).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(reply(500, { success: true }));
    await expect(revokeApiKey(FIRST)).resolves.toBe(false);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(revokeApiKey(FIRST)).resolves.toBe(false);
  });

  it('stores a salted scrypt hash rather than a fast unsalted digest', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    const firstStored = JSON.parse(readFileSync(credsFile, 'utf8')) as { signInKeyHash?: string };
    expect(firstStored.signInKeyHash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(firstStored.signInKeyHash).not.toContain(FIRST);
    expect(firstStored.signInKeyHash).not.toBe(createHash('sha256').update(FIRST).digest('hex'));

    await deleteApiKey();
    await saveApiKey(FIRST, { fromSignIn: true });
    const secondStored = JSON.parse(readFileSync(credsFile, 'utf8')) as { signInKeyHash?: string };
    expect(secondStored.signInKeyHash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(secondStored.signInKeyHash).not.toBe(firstStored.signInKeyHash);
    await expect(loadSignInKey()).resolves.toBe(FIRST);
  });

  it('fails closed when signInKeyHash is malformed', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    const malformedValues: unknown[] = [
      createHash('sha256').update(FIRST).digest('hex'),
      'sha256$abc$def',
      'scrypt$nothex$nothex',
      'scrypt$00$00',
      123,
    ];
    for (const bad of malformedValues) {
      writeFileSync(credsFile, JSON.stringify({ apiKey: FIRST, signInKeyHash: bad }), {
        mode: 0o600,
      });
      await expect(loadSignInKey()).resolves.toBeNull();
    }
  });

  it('rejects pasting over a sign-in key when the old marker cannot be cleared', async () => {
    keyStore.items = {};
    await saveApiKey(FIRST, { fromSignIn: true });
    const elsewhere = join(TEST_HOME, 'elsewhere.json');
    writeFileSync(elsewhere, readFileSync(credsFile, 'utf8'));
    rmSync(credsFile);
    symlinkSync(elsewhere, credsFile);

    await expect(saveApiKey(FIRST)).rejects.toThrow(/Unsafe/);
    expect(JSON.parse(readFileSync(elsewhere, 'utf8')).signInKeyHash).toMatch(
      /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/
    );
  });

  it('still clears the marker when unlink is blocked by a read-only directory', async () => {
    keyStore.items = {};
    await saveApiKey(FIRST, { fromSignIn: true });
    chmodSync(credsFile, 0o400);
    chmodSync(configDir, 0o500);
    try {
      await saveApiKey(FIRST);
      await expect(loadSignInKey()).resolves.toBeNull();
    } finally {
      chmodSync(configDir, 0o700);
      chmodSync(credsFile, 0o600);
    }
  });

  it('does not leave a file key loadable when unlink is blocked by a read-only directory', async () => {
    await saveApiKey(FIRST, { fromSignIn: true });
    chmodSync(configDir, 0o500);
    try {
      await deleteApiKey();
      await expect(loadApiKey()).resolves.toBeNull();
      await expect(loadSignInKey()).resolves.toBeNull();
    } finally {
      chmodSync(configDir, 0o700);
      if (existsSync(credsFile)) chmodSync(credsFile, 0o600);
    }
  });

  it('rejects logout and keeps the sign-in marker for retry when Linux keyring deletion fails', async () => {
    keyStore.items = {};
    await saveApiKey(FIRST, { fromSignIn: true });
    keyStore.refusesClear = true;
    fetchMock.mockRejectedValueOnce(new Error('offline'));

    await expect(runLogoutCommand({ json: true })).rejects.toThrow(
      /Unable to clear credential in Linux keyring/
    );
    await expect(loadApiKey()).resolves.toBe(FIRST);
    await expect(loadSignInKey()).resolves.toBe(FIRST);

    keyStore.refusesClear = false;
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(reply(200, { valid: true, success: true }));
    await runLogoutCommand();

    const revokeCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('action=revoke-by-token')
    );
    expect(revokeCalls).toHaveLength(1);
    expect(revokeCalls[0][0]).toBe(
      'https://example.invalid/functions/v1/mcp-auth?action=revoke-by-token'
    );
    expect(JSON.parse(revokeCalls[0][1].body)).toEqual({ token: FIRST });
    await expect(loadApiKey()).resolves.toBeNull();
    await expect(loadSignInKey()).resolves.toBeNull();
    expect(existsSync(credsFile)).toBe(false);
  });

  it('rejects logout and keeps the sign-in marker during a Linux keyring outage when both lookup and clear fail', async () => {
    keyStore.items = {};
    await saveApiKey(FIRST, { fromSignIn: true });
    keyStore.outage = true;

    await expect(runLogoutCommand({ json: true })).rejects.toThrow(
      /Unable to clear credential in Linux keyring/
    );
    expect(fetchMock).not.toHaveBeenCalled();

    keyStore.outage = false;
    await expect(loadApiKey()).resolves.toBe(FIRST);
    await expect(loadSignInKey()).resolves.toBe(FIRST);

    fetchMock.mockResolvedValue(reply(200, { valid: true, success: true }));
    await runLogoutCommand();

    const revokeCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('action=revoke-by-token')
    );
    expect(revokeCalls).toHaveLength(1);
    expect(JSON.parse(revokeCalls[0][1].body)).toEqual({ token: FIRST });
    await expect(loadApiKey()).resolves.toBeNull();
    await expect(loadSignInKey()).resolves.toBeNull();
    expect(existsSync(credsFile)).toBe(false);
  });

  it('still fails closed and preserves a keyring sign-in marker during an outage even if an older file key exists', async () => {
    keyStore.items = null;
    await saveApiKey(SECOND);
    keyStore.items = {};
    await saveApiKey(FIRST, { fromSignIn: true });

    keyStore.outage = true;
    await expect(deleteApiKey()).rejects.toThrow(/Unable to clear credential in Linux keyring/);

    const stored = JSON.parse(readFileSync(credsFile, 'utf8')) as {
      apiKey?: string;
      signInKeyHash?: string;
    };
    expect(stored.apiKey).toBeUndefined();
    expect(stored.signInKeyHash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);

    keyStore.outage = false;
    await expect(loadSignInKey()).resolves.toBe(FIRST);
  });
});
