/**
 * Interactive setup flow for the Social Neuron MCP server.
 *
 * Triggered by: npx @socialneuron/mcp-server setup
 *
 * 1. Generates PKCE code challenge
 * 2. Opens browser to the Social Neuron authorize page
 * 3. Listens on a local HTTP server for the callback with the API key
 * 4. Completes PKCE exchange to activate the key
 * 5. Stores the key in OS keychain
 * 6. Auto-configures MCP client (Claude Desktop / Claude Code)
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { loadSignInKey, saveApiKey, saveSupabaseUrl, deleteApiKey } from './credentials.js';
import { revokeApiKey } from '../auth/api-keys.js';
import { getSupabaseUrl } from '../lib/supabase.js';

// ── Helpers ──────────────────────────────────────────────────────────

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

export function generatePKCE(): { codeVerifier: string; codeChallenge: string } {
  const verifierBytes = randomBytes(32);
  const codeVerifier = base64url(verifierBytes);
  const challengeHash = createHash('sha256').update(codeVerifier).digest();
  const codeChallenge = base64url(challengeHash);
  return { codeVerifier, codeChallenge };
}

export function isValidSetupApiKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 32 &&
    value.length <= 512 &&
    /^snk_live_[A-Za-z0-9_-]+$/.test(value)
  );
}

export function getAppBaseUrl(): string {
  return process.env.SOCIALNEURON_APP_URL || 'https://www.socialneuron.com';
}

// ── MCP Client Config ────────────────────────────────────────────────

interface McpServerEntry {
  command: string;
  args: string[];
}

interface McpConfig {
  mcpServers?: Record<string, McpServerEntry>;
  [key: string]: unknown;
}

function getConfigPaths(): { path: string; name: string }[] {
  const paths: { path: string; name: string }[] = [];
  const os = platform();

  // Claude Desktop
  if (os === 'darwin') {
    paths.push({
      path: join(
        homedir(),
        'Library',
        'Application Support',
        'Claude',
        'claude_desktop_config.json'
      ),
      name: 'Claude Desktop',
    });
  } else if (os === 'linux') {
    paths.push({
      path: join(homedir(), '.config', 'claude', 'claude_desktop_config.json'),
      name: 'Claude Desktop',
    });
  }

  // Claude Code global
  const claudeCodeGlobal = join(homedir(), '.claude', '.mcp.json');
  if (existsSync(claudeCodeGlobal)) {
    paths.push({ path: claudeCodeGlobal, name: 'Claude Code (global)' });
  }

  // Never modify configuration in the directory from which setup was invoked.
  return paths;
}

export function configureMcpClient(configPath: string): boolean {
  // Auto-configuration is limited to known per-user files on POSIX.
  if (platform() === 'win32' || !constants.O_NOFOLLOW) return false;
  if (!getConfigPaths().some(entry => entry.path === configPath)) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  let temporary: string | undefined;
  try {
    const home = homedir();
    const dir = dirname(configPath);
    let current = home;
    for (const segment of ['', ...relative(home, dir).split(sep)]) {
      if (segment === '..') return false;
      current = join(current, segment);
      if (!existsSync(current)) mkdirSync(current, { mode: 0o700 });
      const entry = lstatSync(current);
      if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022)) return false;
    }

    // Open first and check the open file, so the file that was checked is the file that is read.
    let original: Stats | undefined;
    let config: McpConfig = {};
    let existing: number | undefined;
    try {
      existing = openSync(
        configPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (existing !== undefined) {
      try {
        original = fstatSync(existing);
        if (!original.isFile() || original.uid !== uid || original.nlink !== 1) return false;
        config = JSON.parse(readFileSync(existing, 'utf-8')) as McpConfig;
      } finally {
        closeSync(existing);
      }
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
    config.mcpServers ??= {};
    if (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) return false;
    config.mcpServers['socialneuron'] = { command: 'npx', args: ['-y', '@socialneuron/mcp-server'] };

    const candidate = join(dir, `.socialneuron-${randomUUID()}.tmp`);
    const fd = openSync(candidate, 'wx', 0o600);
    temporary = candidate;
    try {
      writeFileSync(fd, JSON.stringify(config, null, 2) + '\n');
    } finally {
      closeSync(fd);
    }
    const latest = lstatSync(configPath, { throwIfNoEntry: false });
    if (original ? !latest || latest.dev !== original.dev || latest.ino !== original.ino ||
        latest.nlink !== 1 || latest.ctimeMs !== original.ctimeMs : latest) return false;
    renameSync(candidate, configPath);
    temporary = undefined;
    return true;
  } catch {
    return false;
  } finally {
    if (temporary) {
      try { unlinkSync(temporary); } catch { /* never remove the destination */ }
    }
  }
}

// ── HTTP Callback Server ─────────────────────────────────────────────

function readBody(req: IncomingMessage, maxBytes = 16 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        reject(new Error('request_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', reject);
  });
}

// ── PKCE Exchange ────────────────────────────────────────────────────

async function completePkceExchange(codeVerifier: string, state: string): Promise<boolean> {
  const supabaseUrl = getSupabaseUrl();

  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/mcp-auth?action=exchange-key`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code_verifier: codeVerifier, state }),
    });

    if (!response.ok) {
      console.error(`  PKCE exchange failed (HTTP ${response.status}).`);
      return false;
    }

    const data = (await response.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    console.error('  PKCE exchange failed because the authentication service was unavailable.');
    return false;
  }
}

// ── Main Setup Flow ──────────────────────────────────────────────────

export async function runSetup(): Promise<void> {
  console.error('');
  console.error('  Social Neuron MCP Server Setup');
  console.error('  ==============================');
  console.error('');

  // Privacy notice (first-run)
  console.error('  Privacy Notice:');
  console.error('  - Your API key is stored locally in your OS keychain');
  console.error(
    '  - CLI telemetry records tool name, status, and duration — not tool input/output'
  );
  console.error('  - Service-side content processing follows https://socialneuron.com/privacy');
  console.error('  - Set DO_NOT_TRACK=1 to disable telemetry');
  console.error('  - Data export/delete: https://www.socialneuron.com/settings');
  console.error('');

  const { codeVerifier, codeChallenge } = generatePKCE();
  const state = randomUUID();

  // Start local HTTP server on ephemeral port (loopback only)
  const { server, port } = await new Promise<{
    server: ReturnType<typeof createServer>;
    port: number;
  }>((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      resolve({ server: srv, port: addr.port });
    });
    srv.on('error', reject);
  });

  // Build authorize URL
  const baseUrl = getAppBaseUrl();
  const authorizeUrl = new URL('/mcp/authorize', baseUrl);
  authorizeUrl.searchParams.set('callback_port', String(port));
  authorizeUrl.searchParams.set('code_challenge', codeChallenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('state', state);

  // Open browser
  try {
    const open = (await import('open')).default;
    await open(authorizeUrl.toString());
    console.error('  Opening browser for authorization...');
    console.error('');
    console.error('  Waiting for authorization (timeout: 120s)...');
  } catch {
    console.error('  Could not open browser automatically.');
    console.error('  Please open the following URL manually:');
    console.error('');
    console.error(`  ${authorizeUrl.toString()}`);
    console.error('');
    console.error('  Waiting for authorization (timeout: 120s)...');
  }

  // Wait for callback
  const result = await new Promise<{ apiKey: string } | { error: string }>(resolve => {
    const callbackOrigin = new URL(baseUrl).origin;
    const timeout = setTimeout(() => {
      server.close();
      resolve({ error: 'Authorization timed out after 120 seconds.' });
    }, 120_000);

    server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
      // CORS headers for the browser POST
      // Private Network Access (PNA): Chrome requires this header for
      // requests from public HTTPS origins to localhost/private IPs.
      const requestOrigin = req.headers.origin;
      if (requestOrigin !== callbackOrigin) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Origin not allowed' }));
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', callbackOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url === '/callback') {
        try {
          const body = await readBody(req);
          const data = JSON.parse(body) as { api_key?: string; state?: string };

          if (data.state !== state) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'State mismatch' }));
            return;
          }

          if (!isValidSetupApiKey(data.api_key)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid api_key' }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));

          clearTimeout(timeout);
          server.close();
          resolve({ apiKey: data.api_key });
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid request' }));
        }
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  if ('error' in result) {
    console.error('');
    console.error(`  Error: ${result.error}`);
    console.error('  Run "npx @socialneuron/mcp-server setup" to try again.');
    process.exit(1);
  }

  // Complete PKCE exchange to activate the key
  console.error('');
  console.error('  Completing PKCE verification...');
  const exchangeSuccess = await completePkceExchange(codeVerifier, state);

  if (!exchangeSuccess) {
    throw new Error('PKCE verification failed. Credentials were not saved. Run setup again.');
  }
  console.error('  PKCE verification complete.');

  // Store credentials
  const apiKey = result.apiKey;
  await saveNewSignInKey(apiKey);

  const supabaseUrl = getSupabaseUrl();
  await saveSupabaseUrl(supabaseUrl);

  console.error('');
  console.error('  API key stored securely.');
  console.error(`  Key prefix: ${apiKey.substring(0, 12)}...`);

  // Auto-configure MCP clients
  const configPaths = getConfigPaths();
  let configured = false;
  for (const { path, name } of configPaths) {
    if (configureMcpClient(path)) {
      console.error(`  Configured ${name}: ${path}`);
      configured = true;
    }
  }

  if (!configured) {
    console.error('');
    console.error('  No MCP client config found. Add this to your MCP config manually:');
    console.error('');
    console.error('    "socialneuron": {');
    console.error('      "command": "npx",');
    console.error('      "args": ["-y", "@socialneuron/mcp-server"]');
    console.error('    }');
  }

  console.error('');
  console.error('  Setup complete!');
  console.error('');
}

/**
 * Store the key a sign-in just made, then revoke the one an earlier sign-in here left behind: nothing
 * can read it any more, but it would go on counting toward the plan's number of keys. Only when the new
 * key is the one read back: a key store that refuses it can still hold, and return, the previous key.
 */
export async function saveNewSignInKey(apiKey: string): Promise<void> {
  const previous = await loadSignInKey().catch(() => null);
  await saveApiKey(apiKey, { fromSignIn: true });
  if (!previous || previous === apiKey) return;
  const inUse = await loadSignInKey().catch(() => null);
  if (inUse !== apiKey || !(await revokeApiKey(previous))) {
    console.error(
      '  The key from your last sign-in could not be revoked and still counts toward your'
    );
    console.error('  plan. Revoke it at https://www.socialneuron.com/settings/developer');
  }
}

/**
 * Remove stored credentials and log out.
 */
export async function runLogout(): Promise<void> {
  await deleteApiKey();
  console.error('');
  console.error('  Logged out. API key removed.');
  console.error('');
}
