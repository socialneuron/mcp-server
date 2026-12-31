import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';

const { TEST_HOME } = vi.hoisted(() => ({
  TEST_HOME: `/tmp/social-neuron-macos-credentials-test-${process.pid}`,
}));
const TEST_CONFIG_DIR = `${TEST_HOME}/.config/social-neuron`;
const TEST_CREDENTIALS_FILE = `${TEST_CONFIG_DIR}/credentials.json`;

const {
  execFileSync,
  keyringConstructor,
  keyringSetPassword,
  keyringGetPassword,
  keyringDeletePassword,
} = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  keyringConstructor: vi.fn(),
  keyringSetPassword: vi.fn(),
  keyringGetPassword: vi.fn(),
  keyringDeletePassword: vi.fn(),
}));

function keychainItemNotFound(): Error & { status: number } {
  return Object.assign(new Error('The specified item could not be found in the keychain.'), {
    status: 44,
  });
}

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: vi.fn((path: string) => {
      if (path === '/usr' || path === '/usr/bin' || path === '/usr/bin/security') {
        return {
          uid: 0,
          mode: 0o755,
          isDirectory: () => path !== '/usr/bin/security',
          isFile: () => path === '/usr/bin/security',
        };
      }
      return fs.lstatSync(path);
    }),
  };
});

vi.mock('node:os', () => ({
  homedir: () => TEST_HOME,
  platform: () => 'darwin',
}));

vi.mock('node:child_process', () => ({ execFileSync }));
vi.mock('@napi-rs/keyring', () => ({
  Entry: class MockEntry {
    constructor(service: string, account: string) {
      keyringConstructor(service, account);
    }

    setPassword(value: string) {
      keyringSetPassword(value);
    }

    getPassword() {
      return keyringGetPassword();
    }

    deletePassword() {
      return keyringDeletePassword();
    }
  },
}));

import {
  deleteApiKey,
  loadApiKey,
  loadSignInKey,
  loadSupabaseUrl,
  saveApiKey,
  saveSupabaseUrl,
} from './credentials.js';

describe('macOS Keychain credential security', () => {
  beforeEach(() => {
    rmSync(TEST_HOME, { recursive: true, force: true });
    vi.stubEnv('SOCIALNEURON_API_KEY', '');
    vi.stubEnv('SOCIALNEURON_SUPABASE_URL', '');
    vi.stubEnv('SUPABASE_URL', '');
    execFileSync.mockReset();
    keyringConstructor.mockReset();
    keyringSetPassword.mockReset();
    keyringGetPassword.mockReset();
    keyringDeletePassword.mockReset();
  });

  afterEach(() => {
    rmSync(TEST_HOME, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('writes through the native Keychain API without exposing the key to a subprocess', async () => {
    const apiKey = 'snk_test_key_that_must_not_appear_in_argv';

    await saveApiKey(apiKey);

    expect(keyringConstructor).toHaveBeenCalledWith('socialneuron-api-key', 'socialneuron');
    expect(keyringSetPassword).toHaveBeenCalledWith(apiKey);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('remembers a sign-in key by its fingerprint, never by the key itself', async () => {
    const apiKey = 'snk_test_sign_in_key_that_stays_in_keychain';
    keyringGetPassword.mockReturnValue(apiKey);

    await saveApiKey(apiKey, { fromSignIn: true });

    expect(readFileSync(TEST_CREDENTIALS_FILE, 'utf8')).not.toContain(apiKey);
    await expect(loadSignInKey()).resolves.toBe(apiKey);

    await saveApiKey(apiKey);
    await expect(loadSignInKey()).resolves.toBeNull();
  });

  it('does not take another key in the Keychain for its own', async () => {
    await saveApiKey('snk_test_own_sign_in', { fromSignIn: true });
    keyringGetPassword.mockReturnValue('snk_test_someone_elses');

    await expect(loadSignInKey()).resolves.toBeNull();
  });

  it('keeps a sign-in when only the note about it cannot be written', async () => {
    mkdirSync(TEST_CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(`${TEST_HOME}/elsewhere.json`, '{}');
    symlinkSync(`${TEST_HOME}/elsewhere.json`, TEST_CREDENTIALS_FILE);

    await expect(saveApiKey('snk_test_sign_in', { fromSignIn: true })).resolves.toBeUndefined();

    expect(keyringSetPassword).toHaveBeenCalledWith('snk_test_sign_in');
    expect(readFileSync(`${TEST_HOME}/elsewhere.json`, 'utf8')).toBe('{}');
  });

  it('reads through the native Keychain API without invoking a subprocess', async () => {
    keyringGetPassword.mockReturnValue('snk_test_native_read');

    await expect(loadApiKey()).resolves.toBe('snk_test_native_read');

    expect(keyringConstructor).toHaveBeenCalledWith('socialneuron-api-key', 'socialneuron');
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('falls back to a read-only CLI lookup when the native Keychain misses a legacy entry', async () => {
    keyringGetPassword.mockReturnValue(null);
    execFileSync.mockReturnValue('snk_test_legacy_read\n');

    await expect(loadApiKey()).resolves.toBe('snk_test_legacy_read');

    expect(execFileSync).toHaveBeenCalledWith(
      '/usr/bin/security',
      [
        'find-generic-password',
        '-a',
        'socialneuron',
        '-s',
        'socialneuron-api-key',
        '-w',
      ],
      { encoding: 'utf-8', env: expect.objectContaining({ PATH: '/usr/bin:/bin' }), stdio: ['pipe', 'pipe', 'pipe'] }
    );
  });

  const credentialReads = [
    {
      name: 'API key',
      load: loadApiKey,
      service: 'socialneuron-api-key',
      field: 'apiKey',
      value: 'synthetic-api-key',
    },
    {
      name: 'Supabase URL',
      load: loadSupabaseUrl,
      service: 'socialneuron-supabase-url',
      field: 'supabaseUrl',
      value: 'https://synthetic.example',
    },
  ];

  it.each(credentialReads)(
    'reads the $name through the CLI when keyring 2 throws a provider error',
    async ({ load, service, value }) => {
      keyringGetPassword.mockImplementation(() => {
        throw new Error('synthetic native provider unavailable');
      });
      execFileSync.mockReturnValue(value + '\n');

      await expect(load()).resolves.toBe(value);

      expect(keyringGetPassword).toHaveBeenCalledOnce();
      expect(execFileSync).toHaveBeenCalledWith(
        '/usr/bin/security',
        ['find-generic-password', '-a', 'socialneuron', '-s', service, '-w'],
        { encoding: 'utf-8', env: expect.objectContaining({ PATH: '/usr/bin:/bin' }), stdio: ['pipe', 'pipe', 'pipe'] }
      );
      expect(keyringSetPassword).not.toHaveBeenCalled();
      expect(keyringDeletePassword).not.toHaveBeenCalled();
    }
  );

  it.each(credentialReads)(
    'reads the existing $name file fallback when native and CLI providers fail',
    async ({ load, field, value }) => {
      mkdirSync(TEST_CONFIG_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(TEST_CREDENTIALS_FILE, JSON.stringify({ [field]: value }), {
        mode: 0o600,
      });
      keyringGetPassword.mockImplementation(() => {
        throw new Error('synthetic native provider unavailable');
      });
      execFileSync.mockImplementation(() => {
        throw Object.assign(new Error('User interaction is not allowed.'), { status: 36 });
      });

      await expect(load()).resolves.toBe(value);

      expect(keyringGetPassword).toHaveBeenCalledOnce();
      expect(execFileSync).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(TEST_CREDENTIALS_FILE, 'utf8'))).toEqual({
        [field]: value,
      });
      expect(keyringSetPassword).not.toHaveBeenCalled();
      expect(keyringDeletePassword).not.toHaveBeenCalled();
    }
  );

  it('verifies CLI logout when keyring 2 native delete and read both throw', async () => {
    keyringDeletePassword.mockImplementation(() => {
      throw new Error('synthetic native deletion denied');
    });
    keyringGetPassword.mockImplementation(() => {
      throw new Error('synthetic native read denied');
    });
    execFileSync.mockImplementation((_command, args: string[]) => {
      if (args[0] === 'delete-generic-password') return '';
      throw keychainItemNotFound();
    });

    await expect(deleteApiKey()).resolves.toBeUndefined();

    expect(keyringDeletePassword).toHaveBeenCalledOnce();
    expect(keyringGetPassword).toHaveBeenCalledOnce();
    expect(execFileSync.mock.calls.map(([, args]) => args[0])).toEqual([
      'delete-generic-password',
      'find-generic-password',
    ]);
  });

  it('clears only the file API key when provider errors prevent verifying logout', async () => {
    mkdirSync(TEST_CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      TEST_CREDENTIALS_FILE,
      JSON.stringify({ apiKey: 'synthetic-api-key', supabaseUrl: 'https://synthetic.example' }),
      { mode: 0o600 }
    );
    keyringDeletePassword.mockImplementation(() => {
      throw new Error('synthetic native deletion denied');
    });
    keyringGetPassword.mockImplementation(() => {
      throw new Error('synthetic native read denied');
    });
    execFileSync.mockImplementation((_command, args: string[]) => {
      if (args[0] === 'delete-generic-password') return '';
      throw Object.assign(new Error('User interaction is not allowed.'), { status: 36 });
    });

    await expect(deleteApiKey()).rejects.toThrow(
      /Unable to verify removal of the existing Social Neuron Keychain credential/
    );

    expect(JSON.parse(readFileSync(TEST_CREDENTIALS_FILE, 'utf8'))).toEqual({
      supabaseUrl: 'https://synthetic.example',
    });
  });

  it('checks the legacy CLI after native deletion and verifies logout', async () => {
    keyringDeletePassword.mockReturnValue(true);
    keyringGetPassword.mockReturnValue(null);
    execFileSync.mockImplementation(() => {
      throw keychainItemNotFound();
    });

    await deleteApiKey();

    expect(keyringConstructor).toHaveBeenCalledWith('socialneuron-api-key', 'socialneuron');
    expect(keyringDeletePassword).toHaveBeenCalledOnce();
    expect(execFileSync).toHaveBeenCalledWith(
      '/usr/bin/security',
      [
        'delete-generic-password',
        '-a',
        'socialneuron',
        '-s',
        'socialneuron-api-key',
      ],
      { env: expect.objectContaining({ PATH: '/usr/bin:/bin' }), stdio: ['pipe', 'pipe', 'pipe'] }
    );
  });

  it('falls through to legacy CLI deletion when the native Keychain reports a miss', async () => {
    keyringDeletePassword.mockReturnValue(false);
    keyringGetPassword.mockReturnValue(null);
    execFileSync.mockImplementation((_command, args: string[]) => {
      if (args[0] === 'delete-generic-password') return '';
      throw keychainItemNotFound();
    });

    await deleteApiKey();

    expect(execFileSync).toHaveBeenCalledWith(
      '/usr/bin/security',
      [
        'delete-generic-password',
        '-a',
        'socialneuron',
        '-s',
        'socialneuron-api-key',
      ],
      { env: expect.objectContaining({ PATH: '/usr/bin:/bin' }), stdio: ['pipe', 'pipe', 'pipe'] }
    );
  });

  it('retains an existing Keychain value instead of destructively migrating to a file', async () => {
    keyringSetPassword.mockImplementation(() => {
      throw new Error('native write unavailable');
    });
    keyringGetPassword.mockReturnValue(null);
    execFileSync.mockImplementation((_command, args: string[]) => {
      if (args[0] === 'find-generic-password') return 'snk_test_stale_legacy_key\n';
      throw new Error('unexpected command');
    });

    await expect(saveApiKey('snk_test_replacement_key')).rejects.toThrow(
      /existing Social Neuron Keychain credential could not be replaced/
    );
    expect(keyringDeletePassword).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalledWith(
      '/usr/bin/security',
      expect.arrayContaining(['delete-generic-password']),
      expect.anything()
    );
    expect(existsSync(TEST_CREDENTIALS_FILE)).toBe(false);
  });

  it('fails closed when Keychain inspection cannot distinguish absence from unavailability', async () => {
    keyringSetPassword.mockImplementation(() => {
      throw new Error('keychain locked');
    });
    keyringGetPassword.mockImplementation(() => {
      throw new Error('keychain locked');
    });
    execFileSync.mockImplementation(() => {
      throw Object.assign(new Error('User interaction is not allowed.'), { status: 36 });
    });

    await expect(saveApiKey('snk_test_replacement_key')).rejects.toThrow(
      /Unable to verify absence of an existing Social Neuron Keychain credential/
    );
    expect(keyringDeletePassword).not.toHaveBeenCalled();
  });

  it('does not classify an unavailable Keychain as a missing item', async () => {
    keyringSetPassword.mockImplementation(() => {
      throw new Error('keychain unavailable');
    });
    execFileSync.mockImplementation(() => {
      throw Object.assign(new Error('The default keychain could not be found.'), { status: 45 });
    });

    await expect(saveApiKey('snk_test_replacement_key')).rejects.toThrow(
      /Unable to verify absence of an existing Social Neuron Keychain credential/
    );
    expect(keyringDeletePassword).not.toHaveBeenCalled();
  });

  it('writes the file fallback only after Keychain absence is verified', async () => {
    keyringSetPassword.mockImplementation(() => {
      throw new Error('native write unavailable');
    });
    keyringGetPassword.mockReturnValue(null);
    execFileSync.mockImplementation(() => {
      throw keychainItemNotFound();
    });

    await saveApiKey('snk_test_file_replacement');

    expect(JSON.parse(readFileSync(TEST_CREDENTIALS_FILE, 'utf8'))).toMatchObject({
      apiKey: 'snk_test_file_replacement',
    });
    expect(keyringDeletePassword).not.toHaveBeenCalled();
  });

  it('applies the same non-destructive fallback contract to the Supabase URL', async () => {
    keyringSetPassword.mockImplementation(() => {
      throw new Error('native write unavailable');
    });
    keyringGetPassword.mockReturnValue(null);
    execFileSync.mockImplementation(() => {
      throw keychainItemNotFound();
    });

    await saveSupabaseUrl('https://test.supabase.co');

    expect(keyringConstructor).toHaveBeenCalledWith(
      'socialneuron-supabase-url',
      'socialneuron'
    );
    expect(JSON.parse(readFileSync(TEST_CREDENTIALS_FILE, 'utf8'))).toMatchObject({
      supabaseUrl: 'https://test.supabase.co',
    });
    expect(keyringDeletePassword).not.toHaveBeenCalled();
  });

  it('validates an unsafe fallback before touching an existing Keychain credential', async () => {
    mkdirSync(TEST_CONFIG_DIR, { recursive: true, mode: 0o700 });
    const victimDirectory = mkdtempSync(`${TEST_HOME}/victim-`);
    const victimFile = `${victimDirectory}/victim.json`;
    writeFileSync(victimFile, '{"unchanged":true}\n');
    symlinkSync(victimFile, TEST_CREDENTIALS_FILE);
    keyringSetPassword.mockImplementation(() => {
      throw new Error('native write unavailable');
    });
    keyringGetPassword.mockReturnValue('snk_test_existing_key');

    await expect(saveApiKey('snk_test_replacement_key')).rejects.toThrow(/Unsafe/);

    expect(keyringGetPassword).not.toHaveBeenCalled();
    expect(keyringDeletePassword).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(readFileSync(victimFile, 'utf8')).toBe('{"unchanged":true}\n');
  });

  it('removes the file credential even when Keychain logout remains inconclusive', async () => {
    mkdirSync(TEST_CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(TEST_CREDENTIALS_FILE, '{"apiKey":"snk_test_file_key"}\n', { mode: 0o600 });
    keyringDeletePassword.mockImplementation(() => {
      throw new Error('keychain locked');
    });
    execFileSync.mockImplementation(() => {
      throw Object.assign(new Error('User interaction is not allowed.'), { status: 36 });
    });

    await expect(deleteApiKey()).rejects.toThrow(
      /Unable to verify removal of the existing Social Neuron Keychain credential/
    );
    expect(existsSync(TEST_CREDENTIALS_FILE)).toBe(false);
  });
});
