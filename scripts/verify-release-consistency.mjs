#!/usr/bin/env node
/** Verify that npm and GitHub's formal latest release agree with this checkout. */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VALID_TOKEN_RE = /^[\x21-\x7e]+$/;

function resolveGithubToken(githubToken) {
  if (githubToken !== undefined) {
    return typeof githubToken === 'string' ? githubToken.trim() : '';
  }
  const ghToken = typeof process.env.GH_TOKEN === 'string' ? process.env.GH_TOKEN.trim() : '';
  if (ghToken) return ghToken;
  return typeof process.env.GITHUB_TOKEN === 'string' ? process.env.GITHUB_TOKEN.trim() : '';
}

function sanitizeErrorMessage(error, token) {
  let message = error instanceof Error ? error.message : String(error);
  message = message.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  if (token) {
    message = message.replaceAll(token, '[REDACTED]');
  }
  return message;
}

async function readJson(url, label, { accept = 'application/json', fetchImpl = fetch, headers = {} } = {}) {
  const response = await fetchImpl(url, {
    headers: { Accept: accept, 'User-Agent': 'socialneuron-release-gate', ...headers },
    redirect: 'manual',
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
    failures.push(sanitizeErrorMessage(error, token));
  }

  if (token && !VALID_TOKEN_RE.test(token)) {
    failures.push('GitHub latest release: invalid token format');
  } else {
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
      failures.push(sanitizeErrorMessage(error, token));
    }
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
