import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { DELETE_API_KEY, LOAD_API_KEY, VALIDATE_API_KEY } = vi.hoisted(() => ({
  DELETE_API_KEY: vi.fn(),
  LOAD_API_KEY: vi.fn(),
  VALIDATE_API_KEY: vi.fn(),
}));

vi.mock('./credentials.js', () => ({
  deleteApiKey: DELETE_API_KEY,
  loadApiKey: LOAD_API_KEY,
  saveApiKey: vi.fn(),
  saveSupabaseUrl: vi.fn(),
}));

vi.mock('../auth/api-keys.js', () => ({ validateApiKey: VALIDATE_API_KEY }));
vi.mock('./setup.js', () => ({ runSetup: vi.fn(), getAppBaseUrl: vi.fn() }));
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
});
