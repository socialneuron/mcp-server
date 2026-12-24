import { afterEach, expect, it, vi } from 'vitest';

vi.mock('./cli/sn.js', () => ({ runSnCli: vi.fn(async () => undefined), printSnUsage: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

it('does not read a leftover HTTP server setting from the shell', async () => {
  vi.stubEnv('MCP_TRANSPORT', 'http');
  vi.stubEnv('SUPABASE_URL', 'https://another-project.supabase.co');
  vi.stubEnv('SOCIALNEURON_SUPABASE_URL', '');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const argv = process.argv;
  process.argv = ['node', 'sn', '--help'];
  try {
    await import('./sn.js');
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
  } finally {
    process.argv = argv;
  }
  const { getSupabaseUrl, CLOUD_SUPABASE_URL } =
    await vi.importActual<typeof import('./lib/supabase.js')>('./lib/supabase.js');
  expect(getSupabaseUrl()).toBe(CLOUD_SUPABASE_URL);
});
