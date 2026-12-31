import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { DELETE_API_KEY, LOAD_API_KEY, LOAD_SIGN_IN_KEY, REVOKE_API_KEY, VALIDATE_API_KEY } =
  vi.hoisted(() => ({
    DELETE_API_KEY: vi.fn(),
    LOAD_API_KEY: vi.fn(),
    LOAD_SIGN_IN_KEY: vi.fn(),
    REVOKE_API_KEY: vi.fn(),
    VALIDATE_API_KEY: vi.fn(),
  }));

vi.mock('./credentials.js', () => ({
  deleteApiKey: DELETE_API_KEY,
  loadApiKey: LOAD_API_KEY,
  loadSignInKey: LOAD_SIGN_IN_KEY,
  saveApiKey: vi.fn(),
  saveSupabaseUrl: vi.fn(),
}));

vi.mock('../auth/api-keys.js', () => ({
  revokeApiKey: REVOKE_API_KEY,
  validateApiKey: VALIDATE_API_KEY,
}));
vi.mock('./setup.js', () => ({
  runSetup: vi.fn(),
  getAppBaseUrl: vi.fn(),
  saveNewSignInKey: vi.fn(),
}));
vi.mock('../lib/supabase.js', () => ({
  getSupabaseUrl: vi.fn(),
  CLOUD_SUPABASE_URL: 'https://example.invalid',
}));

import { runLogoutCommand } from './commands.js';

describe('runLogoutCommand credential failures', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    LOAD_API_KEY.mockResolvedValue('snk_test_logout_command_1234567890');
    LOAD_SIGN_IN_KEY.mockResolvedValue(null);
    VALIDATE_API_KEY.mockResolvedValue({ valid: true });
    DELETE_API_KEY.mockRejectedValue(new Error('Unable to clear credential in Linux keyring.'));
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => consoleError.mockRestore());

  it('rejects without printing the removed-key success text when deletion fails', async () => {
    await expect(runLogoutCommand()).rejects.toThrow(/Unable to clear credential/);

    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).not.toContain('Key removed from this device.');
    expect(output).not.toContain('Credentials removed from keychain.');
  });

  it('still attempts deletion when loading the stored key rejects', async () => {
    LOAD_API_KEY.mockRejectedValue(new Error('Unable to read credential in Linux keyring.'));

    await expect(runLogoutCommand()).rejects.toThrow(/Unable to clear credential/);

    expect(DELETE_API_KEY).toHaveBeenCalledOnce();
    expect(VALIDATE_API_KEY).not.toHaveBeenCalled();
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).not.toContain('Key removed from this device.');
    expect(output).not.toContain('Credentials removed from keychain.');
  });

  it('reports local credential cleanup only after deletion resolves', async () => {
    DELETE_API_KEY.mockResolvedValue(undefined);

    await expect(runLogoutCommand()).resolves.toBeUndefined();

    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('Local credential cleared.');
    expect(output).toContain('Credentials cleared locally.');
    expect(output).not.toContain('Credentials removed from keychain.');
  });

  it('revokes the key its own sign-in made, before clearing it', async () => {
    const key = 'snk_test_own_sign_in_1234567890';
    LOAD_API_KEY.mockResolvedValue(key);
    LOAD_SIGN_IN_KEY.mockResolvedValue(key);
    REVOKE_API_KEY.mockResolvedValue(true);
    DELETE_API_KEY.mockResolvedValue(undefined);

    await runLogoutCommand();

    expect(REVOKE_API_KEY).toHaveBeenCalledExactlyOnceWith(key);
    expect(REVOKE_API_KEY.mock.invocationCallOrder[0]).toBeLessThan(
      DELETE_API_KEY.mock.invocationCallOrder[0]
    );
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('Your sign-in key was revoked.');
    expect(output).not.toContain(key);
  });

  it('still signs out, and says the key still counts, when it could not be revoked', async () => {
    LOAD_SIGN_IN_KEY.mockResolvedValue('snk_test_own_sign_in_1234567890');
    REVOKE_API_KEY.mockResolvedValue(false);
    DELETE_API_KEY.mockResolvedValue(undefined);

    await runLogoutCommand();

    expect(DELETE_API_KEY).toHaveBeenCalledOnce();
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('still counts toward your plan');
    expect(output).toContain('https://www.socialneuron.com/settings/developer');
    expect(output).not.toContain('Your sign-in key was revoked.');
  });

  it('never revokes a pasted or environment key, and says where to do it', async () => {
    DELETE_API_KEY.mockResolvedValue(undefined);

    await runLogoutCommand();

    expect(REVOKE_API_KEY).not.toHaveBeenCalled();
    const output = consoleError.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('To revoke the key server-side');
  });

  it.each([true, false])('reports key_revoked: %s in JSON', async revoked => {
    LOAD_SIGN_IN_KEY.mockResolvedValue('snk_test_own_sign_in_1234567890');
    REVOKE_API_KEY.mockResolvedValue(revoked);
    DELETE_API_KEY.mockResolvedValue(undefined);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await runLogoutCommand({ json: true });
      expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual({
        ok: true,
        message: 'Credentials removed',
        key_revoked: revoked,
        schema_version: '1',
      });
    } finally {
      write.mockRestore();
    }
  });
});
