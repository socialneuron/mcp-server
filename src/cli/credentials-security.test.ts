import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const { TEST_HOME } = vi.hoisted(() => ({
  TEST_HOME: `${process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? '/tmp'}/social-neuron-credentials-security-test-${process.pid}`,
}));

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: vi.fn((path: string) => {
      if (path === '/usr' || path === '/usr/bin' || path === '/usr/bin/secret-tool') {
        return {
          uid: 0,
          mode: 0o755,
          isDirectory: () => path !== '/usr/bin/secret-tool',
          isFile: () => path === '/usr/bin/secret-tool',
        };
      }
      return fs.lstatSync(path);
    }),
  };
});

vi.mock('node:os', () => ({
  homedir: () => TEST_HOME,
  platform: () => 'linux',
}));

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(() => {
    throw new Error('secret service unavailable in test');
  }),
}));

import { execFileSync } from 'node:child_process';
import { deleteApiKey, loadApiKey, saveApiKey } from './credentials.js';

describe('credential file fallback security', () => {
  beforeEach(() => {
    rmSync(TEST_HOME, { recursive: true, force: true });
    delete process.env.SOCIALNEURON_API_KEY;
  });

  afterAll(() => rmSync(TEST_HOME, { recursive: true, force: true }));

  it('uses only the trusted helper and a restricted environment for store, lookup and clear', async () => {
    const calls = vi.mocked(execFileSync);
    calls.mockClear();
    const key = 'snk_test_credential_contract_1234567890';
    await saveApiKey(key);
    await loadApiKey();
    await deleteApiKey();
    expect(calls).toHaveBeenCalledTimes(4);
    for (const [index, operation] of ['store', 'lookup', 'clear', 'lookup'].entries()) {
      expect(calls).toHaveBeenNthCalledWith(
        index + 1,
        '/usr/bin/secret-tool',
        expect.arrayContaining([operation]),
        expect.objectContaining({ env: expect.objectContaining({ PATH: '/usr/bin:/bin' }) })
      );
    }
  });

  it.each([
    { uid: 0, mode: 0o777, regular: true },
    { uid: 1000, mode: 0o755, regular: true },
    { uid: 0, mode: 0o755, regular: false },
  ])('rejects an unsafe helper before passing credentials to a process (%j)', async entry => {
    vi.mocked(execFileSync).mockClear();
    const directory = { uid: 0, mode: 0o755, isDirectory: () => true };
    vi.mocked(lstatSync)
      .mockReturnValueOnce(directory as ReturnType<typeof lstatSync>)
      .mockReturnValueOnce(directory as ReturnType<typeof lstatSync>)
      .mockReturnValueOnce({
        uid: entry.uid,
        mode: entry.mode,
        isFile: () => entry.regular,
      } as ReturnType<typeof lstatSync>);
    await saveApiKey('snk_test_credential_contract_1234567890');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('writes an owner-only directory and file when the secret service is unavailable', async () => {
    const key = 'snk_test_credential_contract_1234567890';
    await saveApiKey(key);

    const directory = join(TEST_HOME, '.config', 'social-neuron');
    const file = join(directory, 'credentials.json');
    expect(lstatSync(directory).mode & 0o077).toBe(0);
    expect(lstatSync(file).mode & 0o077).toBe(0);
    expect(await loadApiKey()).toBe(key);
  });

  it('refuses a symlinked credential directory', async () => {
    const config = join(TEST_HOME, '.config');
    const target = join(TEST_HOME, 'attacker-controlled');
    mkdirSync(config, { recursive: true });
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(config, 'social-neuron'));

    await expect(saveApiKey('snk_test_credential_contract_1234567890')).rejects.toThrow(/Unsafe/);
  });

  it('does not follow a credential-file symlink or overwrite its target', async () => {
    const directory = join(TEST_HOME, '.config', 'social-neuron');
    const victim = join(TEST_HOME, 'victim.txt');
    mkdirSync(directory, { recursive: true });
    writeFileSync(victim, 'unchanged');
    symlinkSync(victim, join(directory, 'credentials.json'));

    await expect(saveApiKey('snk_test_credential_contract_1234567890')).rejects.toThrow(/Unsafe/);
    expect(readFileSync(victim, 'utf8')).toBe('unchanged');
  });

  it('refuses to read a credential-file symlink', async () => {
    const directory = join(TEST_HOME, '.config', 'social-neuron');
    const victim = join(TEST_HOME, 'victim.json');
    mkdirSync(directory, { recursive: true });
    writeFileSync(victim, JSON.stringify({ apiKey: 'snk_test_attacker_value_1234567890' }));
    symlinkSync(victim, join(directory, 'credentials.json'));

    await expect(loadApiKey()).rejects.toThrow(/Unsafe/);
  });

  it('does not truncate a multiply-linked credential inode', async () => {
    const directory = join(TEST_HOME, '.config', 'social-neuron');
    const victim = join(TEST_HOME, 'victim.json');
    mkdirSync(directory, { recursive: true });
    writeFileSync(victim, 'unchanged');
    linkSync(victim, join(directory, 'credentials.json'));

    await expect(saveApiKey('snk_test_credential_contract_1234567890')).rejects.toThrow(/Unsafe/);
    expect(readFileSync(victim, 'utf8')).toBe('unchanged');
  });
});
