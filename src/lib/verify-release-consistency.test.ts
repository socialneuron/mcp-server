import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error -- JS script verified at runtime via Vitest
import { verifyReleaseConsistency } from '../../scripts/verify-release-consistency.mjs';

const NPM_ORIGIN = 'https://registry.npmjs.org';
const GITHUB_ORIGIN = 'https://api.github.com';

interface RecordedCall {
  origin: string;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
}

function makeFetch(options: {
  npmStatus?: number;
  npmBody?: Record<string, unknown>;
  githubStatus?: number;
  githubBody?: Record<string, unknown>;
}) {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const origin = new URL(String(url)).origin;
    const headers = Object.fromEntries(
      Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k, String(v)])
    );
    calls.push({ origin, headers, redirect: init?.redirect });
    if (origin === NPM_ORIGIN) {
      const status = options.npmStatus ?? 200;
      return new Response(JSON.stringify(options.npmBody ?? { version: '4.0.6' }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (origin === GITHUB_ORIGIN) {
      const status = options.githubStatus ?? 200;
      return new Response(
        JSON.stringify(
          options.githubBody ?? { tag_name: 'v4.0.6', draft: false, prerelease: false }
        ),
        {
          status,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    throw new Error(`Unexpected origin: ${origin}`);
  });
  return { fetchImpl, calls };
}

describe('verifyReleaseConsistency', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('passes when npm latest and final GitHub latest release match pkgVersion', async () => {
    const { fetchImpl } = makeFetch({
      npmBody: { version: '4.0.6' },
      githubBody: { tag_name: 'v4.0.6', draft: false, prerelease: false },
    });
    const result = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl,
      githubToken: '',
    });
    expect(result).toEqual({ ok: true, expected: 'v4.0.6', failures: [] });
  });

  it('sends Bearer auth and GitHub API version only to api.github.com, never registry.npmjs.org', async () => {
    const { fetchImpl, calls } = makeFetch({});
    const result = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl,
      githubToken: '  ghs_example_token  ',
    });
    expect(result.ok).toBe(true);
    const npmCall = calls.find(c => c.origin === NPM_ORIGIN);
    const ghCall = calls.find(c => c.origin === GITHUB_ORIGIN);
    expect(npmCall).toBeDefined();
    expect(ghCall).toBeDefined();
    expect(npmCall?.headers.Authorization).toBeUndefined();
    expect(npmCall?.headers['X-GitHub-Api-Version']).toBeUndefined();
    expect(ghCall?.headers.Authorization).toBe('Bearer ghs_example_token');
    expect(ghCall?.headers['X-GitHub-Api-Version']).toBe('2022-11-28');
  });

  it('prefers GH_TOKEN over GITHUB_TOKEN when reading env and trims whitespace', async () => {
    vi.stubEnv('GH_TOKEN', '  gh_primary  ');
    vi.stubEnv('GITHUB_TOKEN', 'gh_fallback');
    const { fetchImpl, calls } = makeFetch({});
    await verifyReleaseConsistency({ pkgVersion: '4.0.6', fetchImpl });
    const ghCall = calls.find(c => c.origin === GITHUB_ORIGIN);
    expect(ghCall?.headers.Authorization).toBe('Bearer gh_primary');
  });

  it('falls back to GITHUB_TOKEN when GH_TOKEN is blank', async () => {
    vi.stubEnv('GH_TOKEN', '   ');
    vi.stubEnv('GITHUB_TOKEN', '  gh_fallback  ');
    const { fetchImpl, calls } = makeFetch({});
    await verifyReleaseConsistency({ pkgVersion: '4.0.6', fetchImpl });
    const ghCall = calls.find(c => c.origin === GITHUB_ORIGIN);
    expect(ghCall?.headers.Authorization).toBe('Bearer gh_fallback');
  });

  it('omits Authorization when token is unset or whitespace-only', async () => {
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '   ');
    const { fetchImpl, calls } = makeFetch({});
    await verifyReleaseConsistency({ pkgVersion: '4.0.6', fetchImpl });
    const ghCall = calls.find(c => c.origin === GITHUB_ORIGIN);
    expect(ghCall?.headers.Authorization).toBeUndefined();
    expect(ghCall?.headers['X-GitHub-Api-Version']).toBeUndefined();
  });

  it('ignores non-string githubToken overrides without coercing them', async () => {
    for (const override of [null, 123, { token: 'secret' }] as unknown[]) {
      const { fetchImpl, calls } = makeFetch({});
      const result = await verifyReleaseConsistency({
        pkgVersion: '4.0.6',
        fetchImpl,
        githubToken: override,
      });
      expect(result.ok).toBe(true);
      const ghCall = calls.find(c => c.origin === GITHUB_ORIGIN);
      expect(ghCall?.headers.Authorization).toBeUndefined();
      expect(ghCall?.headers['X-GitHub-Api-Version']).toBeUndefined();
    }
  });

  it('rejects malformed tokens without calling GitHub or leaking the token', async () => {
    for (const badToken of ['tok\nwith-newline', 'tok with space', 'tok\u2014nonascii']) {
      const { fetchImpl, calls } = makeFetch({});
      const result = await verifyReleaseConsistency({
        pkgVersion: '4.0.6',
        fetchImpl,
        githubToken: badToken,
      });
      expect(result.ok).toBe(false);
      expect(result.failures).toEqual(['GitHub latest release: invalid token format']);
      expect(result.failures.join(' ')).not.toContain(badToken);
      expect(calls.find(c => c.origin === GITHUB_ORIGIN)).toBeUndefined();
    }
  });

  it('redacts raw tokens and Bearer values from thrown fetch errors', async () => {
    const secret = 'ghp_secret_value_12345';
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const origin = new URL(String(url)).origin;
      if (origin === NPM_ORIGIN) {
        return new Response(JSON.stringify({ version: '4.0.6' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`request failed with Bearer ${secret} and raw=${secret}`);
    });
    const result = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl,
      githubToken: secret,
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join(' ')).not.toContain(secret);
    expect(result.failures[0]).toContain('Bearer [REDACTED]');
    expect(result.failures[0]).toContain('raw=[REDACTED]');
  });

  it('uses manual redirect mode and fails cleanly on 302 responses', async () => {
    const { fetchImpl, calls } = makeFetch({ npmStatus: 302, githubStatus: 302 });
    const result = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl,
      githubToken: 'ghs_redirect_test',
    });
    expect(calls.every(c => c.redirect === 'manual')).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(['npm latest: HTTP 302', 'GitHub latest release: HTTP 302']);
  });

  it('fails clearly on npm version mismatch', async () => {
    const { fetchImpl } = makeFetch({ npmBody: { version: '4.0.5' } });
    const result = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl,
      githubToken: '',
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(['npm latest 4.0.5 !== package 4.0.6']);
  });

  it('fails clearly on GitHub tag mismatch', async () => {
    const { fetchImpl } = makeFetch({
      githubBody: { tag_name: 'v4.0.5', draft: false, prerelease: false },
    });
    const result = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl,
      githubToken: '',
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(['GitHub latest release v4.0.5 !== v4.0.6']);
  });

  it('fails clearly on draft or prerelease GitHub release', async () => {
    const draftRun = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl: makeFetch({
        githubBody: { tag_name: 'v4.0.6', draft: true, prerelease: false },
      }).fetchImpl,
      githubToken: '',
    });
    expect(draftRun.ok).toBe(false);
    expect(draftRun.failures).toEqual(['GitHub latest release v4.0.6 is not a final release']);

    const preRun = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl: makeFetch({
        githubBody: { tag_name: 'v4.0.6', draft: false, prerelease: true },
      }).fetchImpl,
      githubToken: '',
    });
    expect(preRun.ok).toBe(false);
    expect(preRun.failures).toEqual(['GitHub latest release v4.0.6 is not a final release']);
  });

  it('fails clearly on HTTP 403 and HTTP 500 responses', async () => {
    const gh403 = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl: makeFetch({ githubStatus: 403 }).fetchImpl,
      githubToken: '',
    });
    expect(gh403.ok).toBe(false);
    expect(gh403.failures).toEqual(['GitHub latest release: HTTP 403']);

    const npm500 = await verifyReleaseConsistency({
      pkgVersion: '4.0.6',
      fetchImpl: makeFetch({ npmStatus: 500 }).fetchImpl,
      githubToken: '',
    });
    expect(npm500.ok).toBe(false);
    expect(npm500.failures).toEqual(['npm latest: HTTP 500']);
  });
});
