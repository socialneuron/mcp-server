#!/usr/bin/env node
/** Verify that npm and GitHub's formal latest release agree with this checkout. */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function resolveGithubToken(githubToken) {
  if (githubToken !== undefined) {
    return String(githubToken).trim();
  }
  return process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || '';
}

async function readJson(url, label, { accept = 'application/json', fetchImpl = fetch, headers = {} } = {}) {
  const response = await fetchImpl(url, {
    headers: { Accept: accept, 'User-Agent': 'socialneuron-release-gate', ...headers },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
  return response.json();
}

export async function verifyReleaseConsistency({ pkgVersion, fetchImpl = fetch, githubToken } = {}) {
  const expected = `v${pkgVersion}`;
  const failures = [];
  const token = resolveGithubToken(githubToken);

  try {
    const npm = await readJson(
      'https://registry.npmjs.org/@socialneuron%2Fmcp-server/latest',
      'npm latest',
      { fetchImpl }
    );
    if (npm.version !== pkgVersion) {
      failures.push(`npm latest ${npm.version ?? '<missing>'} !== package ${pkgVersion}`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  try {
    const githubHeaders = token
      ? {
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        }
      : {};
    const release = await readJson(
      'https://api.github.com/repos/socialneuron/mcp-server/releases/latest',
      'GitHub latest release',
      {
        accept: 'application/vnd.github+json',
        fetchImpl,
        headers: githubHeaders,
      }
    );
    if (release.tag_name !== expected) {
      failures.push(`GitHub latest release ${release.tag_name ?? '<missing>'} !== ${expected}`);
    }
    if (release.draft || release.prerelease) {
      failures.push(`GitHub latest release ${release.tag_name ?? '<missing>'} is not a final release`);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  return { ok: failures.length === 0, expected, failures };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const result = await verifyReleaseConsistency({ pkgVersion: pkg.version });
  if (!result.ok) {
    console.error('[verify-release-consistency] FAILED');
    for (const failure of result.failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`[verify-release-consistency] OK — npm ${pkg.version}, GitHub ${result.expected}`);
}
