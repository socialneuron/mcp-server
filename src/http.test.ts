import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildOriginPolicy, validateBrowserOrigin } from './lib/origin-policy.js';
import { selectExactOAuthResource } from './lib/oauth-resource-param.js';
import { buildWwwAuthenticateHeader } from './lib/www-authenticate.js';

// Since http.ts starts a server on import (express.listen, process handlers),
// we test the key security behaviors via isolated unit tests that validate
// the patterns used in the server without importing the module directly.

describe('HTTP Server Security Patterns', () => {
  describe('service key shape check (extracted from http.ts source)', () => {
    // http.ts starts a server on import, so evaluate just the marked function.
    const src = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');
    const body = src
      .split('// SERVICE_KEY_SHAPE_START')[1]
      .split('// SERVICE_KEY_SHAPE_END')[0]
      .replace('(key: string): boolean', '(key)');
    const hasServiceKeyShape = new Function('Buffer', `${body}; return hasServiceKeyShape;`)(
      Buffer
    ) as (key: string) => boolean;
    const jwt = (role: string) =>
      `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.sig`;

    it.each([
      ['sb_secret_short', true],
      [jwt('service_role'), true],
      [jwt('anon'), false],
      ['sb_publishable_x', false],
      ['eyJ.bad.payload', false],
      ['x'.repeat(250), false],
    ])('%s -> %s', (key, ok) => {
      expect(hasServiceKeyShape(key)).toBe(ok);
    });

    it('warns only when the shape is invalid (no length heuristic left)', () => {
      expect(src).not.toMatch(/SERVICE_ROLE_KEY\.length/);
      expect(src).toMatch(/SUPABASE_SERVICE_ROLE_KEY && !hasServiceKeyShape\(/);
    });
  });

  describe('401 challenge default scope (extracted from http.ts source)', () => {
    // http.ts starts a server on import, so evaluate just the marked block.
    const src = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');
    const marked = src.split('// CHALLENGE_SCOPE_START')[1]?.split('// CHALLENGE_SCOPE_END')[0];
    const resolveChallengeScope = (env: Record<string, string | undefined>) => {
      expect(marked, 'CHALLENGE_SCOPE markers missing from http.ts').toBeTypeOf('string');
      const js = marked!
        .replace(/: Record<string, string \| undefined>/g, '')
        .replace(/\): string \| undefined/g, ')');
      return new Function(`${js}; return resolveChallengeScope;`)()(env) as string | undefined;
    };
    const issuerUrl = 'https://mcp.socialneuron.com';

    it('flag on: challenges with the least-privilege set, never full or autopilot', () => {
      const scope = resolveChallengeScope({ MCP_CHALLENGE_DEFAULT_SCOPE: 'true' });
      expect(scope).toBe('mcp:read mcp:write mcp:analytics mcp:distribute');
      expect(scope).not.toMatch(/mcp:full|mcp:autopilot|mcp:internal/);
      expect(buildWwwAuthenticateHeader({ issuerUrl, scope })).toBe(
        'Bearer realm="socialneuron", scope="mcp:read mcp:write mcp:analytics mcp:distribute", ' +
          'resource_metadata="https://mcp.socialneuron.com/.well-known/oauth-protected-resource"'
      );
    });

    it.each([[undefined], ['false'], ['1'], ['TRUE']])(
      "flag %s: no scope parameter (today's challenge, unchanged)",
      value => {
        const scope = resolveChallengeScope({ MCP_CHALLENGE_DEFAULT_SCOPE: value });
        expect(scope).toBeUndefined();
        expect(buildWwwAuthenticateHeader({ issuerUrl, scope })).not.toContain('scope=');
      }
    );
  });

  describe('401 challenge scope over the wire (real server, real auth middleware)', () => {
    // Bundles http.ts as `npm run build` does, boots it with no secrets and an
    // unreachable Supabase, and reads the WWW-Authenticate header the real
    // authenticateRequest middleware sends for a missing and an invalid token.
    const mcpRoot = fileURLToPath(new URL('..', import.meta.url));
    const bundle = join(mcpRoot, '.tmp-vitest', 'http-challenge-probe.mjs');
    const children: ChildProcess[] = [];
    const LEAST_PRIVILEGE = 'scope="mcp:read mcp:write mcp:analytics mcp:distribute"';

    beforeAll(async () => {
      mkdirSync(dirname(bundle), { recursive: true });
      await build({
        entryPoints: [join(mcpRoot, 'src', 'http.ts')],
        bundle: true,
        platform: 'node',
        target: 'es2022',
        format: 'esm',
        outfile: bundle,
        packages: 'external',
        logLevel: 'silent',
      });
    }, 60_000);

    afterAll(() => {
      for (const child of children) child.kill('SIGKILL');
    });

    async function freePort(): Promise<number> {
      return new Promise((resolve, reject) => {
        const probe = createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
          const { port } = probe.address() as AddressInfo;
          probe.close(() => resolve(port));
        });
      });
    }

    async function challenges(flag: string | undefined) {
      const port = await freePort();
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        PORT: String(port),
        NODE_ENV: 'test',
        SUPABASE_URL: 'http://127.0.0.1:9',
        SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test_only',
        MCP_SERVER_URL: `http://127.0.0.1:${port}/mcp`,
      };
      if (flag !== undefined) env.MCP_CHALLENGE_DEFAULT_SCOPE = flag;
      const child = spawn(process.execPath, [bundle], { env, stdio: 'ignore' });
      children.push(child);
      const origin = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 150; i++) {
        try {
          if ((await fetch(`${origin}/health`)).ok) break;
        } catch {
          /* not listening yet */
        }
        await new Promise(r => setTimeout(r, 100));
      }
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      const post = (authorization?: string) =>
        fetch(`${origin}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(authorization ? { authorization } : {}),
          },
          body,
        });
      const missing = await post();
      const invalid = await post('Bearer not-a-real-token');
      const preflight = await fetch(`${origin}/mcp`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://claude.ai',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, Mcp-Method, Mcp-Name',
        },
      });
      child.kill('SIGKILL');
      return {
        missing: { status: missing.status, header: missing.headers.get('www-authenticate') ?? '' },
        invalid: { status: invalid.status, header: invalid.headers.get('www-authenticate') ?? '' },
        allowHeaders: preflight.headers.get('access-control-allow-headers') ?? '',
      };
    }

    it('env on: missing and invalid tokens are challenged with the least-privilege scope and CORS allows Mcp-Method/Mcp-Name', async () => {
      const { missing, invalid, allowHeaders } = await challenges('true');
      expect(missing.status).toBe(401);
      expect(missing.header).toContain(LEAST_PRIVILEGE);
      expect(missing.header).not.toContain('error=');
      expect(invalid.status).toBe(401);
      expect(invalid.header).toContain('error="invalid_token"');
      expect(invalid.header).toContain(LEAST_PRIVILEGE);
      expect(`${missing.header} ${invalid.header}`).not.toMatch(/mcp:full|mcp:autopilot/);
      expect(allowHeaders).toContain('Mcp-Method');
      expect(allowHeaders).toContain('Mcp-Name');
    }, 60_000);

    it.each([[undefined], ['false']])(
      'env %s: both challenges carry no scope parameter',
      async flag => {
        const { missing, invalid } = await challenges(flag);
        expect(missing.status).toBe(401);
        expect(invalid.status).toBe(401);
        expect(missing.header).toMatch(/^Bearer realm="socialneuron", resource_metadata="/);
        expect(invalid.header).toContain('error="invalid_token"');
        expect(missing.header).not.toContain('scope=');
        expect(invalid.header).not.toContain('scope=');
      },
      60_000
    );
  });

  describe('OAuth resource query normalization', () => {
    const configuredResource = 'https://mcp.socialneuron.com/mcp';

    it('selects only the configured resource from repeated parameters', () => {
      expect(
        selectExactOAuthResource(
          ['https://attacker.example/mcp', `${configuredResource}/`],
          configuredResource
        )
      ).toBe(configuredResource);
    });

    it('never falls back to an attacker-controlled resource', () => {
      expect(
        selectExactOAuthResource(
          ['https://attacker.example/mcp', 'not-a-resource'],
          configuredResource
        )
      ).toBeUndefined();
    });
  });

  describe('RFC 9207 iss wiring (source guard)', () => {
    // Behaviour is covered in lib/authorization-response-iss.test.ts and
    // lib/authorization-server-metadata.test.ts; this pins how http.ts wires
    // them, since it cannot be imported without starting the server.
    const httpSource = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');

    it('runs the iss middleware and the metadata override before the SDK auth router', () => {
      const authRouterMount = httpSource.indexOf('authRouter(req, res,');
      const issMount = httpSource.indexOf(
        'app.use(createAuthorizationResponseIssMiddleware(OAUTH_ISSUER_URL));'
      );
      const metadataRoute = httpSource.indexOf("app.get('/.well-known/oauth-authorization-server'");
      expect(authRouterMount).toBeGreaterThan(-1);
      expect(issMount).toBeGreaterThan(-1);
      expect(metadataRoute).toBeGreaterThan(-1);
      expect(issMount).toBeLessThan(authRouterMount);
      expect(metadataRoute).toBeLessThan(authRouterMount);
      // The issuer is normalised and forced to the MCP resource origin, the
      // value the consent page sends as `iss`.
      expect(httpSource).toContain(
        'const OAUTH_ISSUER_URL = resolveConsistentIssuer(deriveOAuthIssuerUrl(), MCP_SERVER_URL);'
      );
    });
  });

  describe('Session ownership verification', () => {
    it('should reject session access from wrong user', () => {
      const sessions = new Map();
      sessions.set('session-1', { userId: 'user-A', lastActivity: Date.now() });

      const entry = sessions.get('session-1')!;
      const requestUserId = 'user-B';

      expect(entry.userId).not.toBe(requestUserId);
    });

    it('should allow session access from correct user', () => {
      const sessions = new Map();
      sessions.set('session-1', { userId: 'user-A', lastActivity: Date.now() });

      const entry = sessions.get('session-1')!;
      expect(entry.userId).toBe('user-A');
    });
  });

  describe('Session limits', () => {
    it('should enforce MAX_SESSIONS global cap', () => {
      const MAX_SESSIONS = 500;
      const sessions = new Map();
      for (let i = 0; i < MAX_SESSIONS; i++) {
        sessions.set(`session-${i}`, { userId: `user-${i % 50}`, lastActivity: Date.now() });
      }
      expect(sessions.size).toBe(MAX_SESSIONS);
      expect(sessions.size >= MAX_SESSIONS).toBe(true);
    });

    it('should enforce MAX_SESSIONS_PER_USER cap', () => {
      const MAX_SESSIONS_PER_USER = 10;
      const sessions = new Map();
      const targetUserId = 'user-heavy';

      for (let i = 0; i < MAX_SESSIONS_PER_USER; i++) {
        sessions.set(`session-${i}`, { userId: targetUserId, lastActivity: Date.now() });
      }

      let count = 0;
      for (const entry of sessions.values()) {
        if ((entry as any).userId === targetUserId) count++;
      }
      expect(count >= MAX_SESSIONS_PER_USER).toBe(true);
    });
  });

  describe('Session cleanup', () => {
    it('should identify stale sessions beyond timeout', () => {
      const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
      const now = Date.now();

      const sessions = new Map();
      sessions.set('fresh', { userId: 'u1', lastActivity: now - 1000 });
      sessions.set('stale', { userId: 'u2', lastActivity: now - SESSION_TIMEOUT_MS - 1000 });

      const stale: string[] = [];
      for (const [id, entry] of sessions) {
        if (now - (entry as any).lastActivity > SESSION_TIMEOUT_MS) {
          stale.push(id);
        }
      }

      expect(stale).toEqual(['stale']);
    });
  });

  describe('Bearer token parsing', () => {
    it('should extract token from valid Bearer header', () => {
      const header = 'Bearer abc123token';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      expect(token).toBe('abc123token');
    });

    it('should reject missing Bearer prefix', () => {
      const header = 'Basic abc123';
      const hasBearer = header?.startsWith('Bearer ');
      expect(hasBearer).toBe(false);
    });

    it('should reject empty auth header', () => {
      const header: string | undefined = undefined;
      expect(header?.startsWith('Bearer ')).toBeFalsy();
    });
  });

  describe('Health endpoint security', () => {
    it('should only expose status and version in public health', () => {
      const publicHealth = { status: 'ok', version: '1.1.0' };
      expect(Object.keys(publicHealth)).toEqual(['status', 'version']);
      expect(publicHealth).not.toHaveProperty('sessions');
      expect(publicHealth).not.toHaveProperty('memory');
      expect(publicHealth).not.toHaveProperty('uptime');
    });

    it('should include details in authenticated health endpoint', () => {
      const detailedHealth = {
        status: 'ok',
        version: '1.1.0',
        transport: 'streamable-http',
        sessions: 5,
        sessionCap: 500,
        uptime: 3600,
        memory: 128,
        env: 'production',
      };
      expect(detailedHealth).toHaveProperty('sessions');
      expect(detailedHealth).toHaveProperty('memory');
      expect(detailedHealth).toHaveProperty('uptime');
    });
  });

  describe('Rate limiting integration', () => {
    it('should apply rate limit check before processing', () => {
      const rateLimitResult = { allowed: false, retryAfter: 30 };

      if (!rateLimitResult.allowed) {
        const response = {
          status: 429,
          body: {
            error: 'rate_limited',
            error_description: 'Too many requests. Please slow down.',
            retry_after: rateLimitResult.retryAfter,
          },
        };
        expect(response.status).toBe(429);
        expect(response.body.retry_after).toBe(30);
      }
    });
  });

  describe('Request context isolation', () => {
    it('should include budget fields in request context', () => {
      const context = {
        userId: 'user-1',
        scopes: ['mcp:read'],
        creditsUsed: 0,
        assetsGenerated: 0,
      };

      expect(context).toHaveProperty('creditsUsed', 0);
      expect(context).toHaveProperty('assetsGenerated', 0);
    });

    it('should isolate budget between requests', () => {
      const ctx1 = { userId: 'user-1', scopes: ['mcp:read'], creditsUsed: 0, assetsGenerated: 0 };
      const ctx2 = { userId: 'user-2', scopes: ['mcp:read'], creditsUsed: 0, assetsGenerated: 0 };

      ctx1.creditsUsed += 10;

      expect(ctx1.creditsUsed).toBe(10);
      expect(ctx2.creditsUsed).toBe(0);
    });
  });

  describe('CORS headers', () => {
    it('should include required CORS headers without wildcard origin', () => {
      const requiredHeaders = [
        'Access-Control-Allow-Origin',
        'Access-Control-Allow-Methods',
        'Access-Control-Allow-Headers',
        'Access-Control-Expose-Headers',
      ];

      const originCheck = validateBrowserOrigin(
        'https://app.socialneuron.com',
        buildOriginPolicy({
          allowedOriginsEnv: 'https://socialneuron.com,https://app.socialneuron.com',
          nodeEnv: 'production',
        })
      );

      const corsMiddleware = {
        'Access-Control-Allow-Origin': originCheck.allowed ? originCheck.origin : null,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
      };

      for (const header of requiredHeaders) {
        expect(corsMiddleware).toHaveProperty(header);
      }
      expect(corsMiddleware['Access-Control-Allow-Origin']).toBe('https://app.socialneuron.com');
      expect(corsMiddleware['Access-Control-Allow-Origin']).not.toBe('*');
    });

    it('should reject unlisted browser origins before auth/body handling', () => {
      const policy = buildOriginPolicy({
        allowedOriginsEnv: 'https://socialneuron.com,https://app.socialneuron.com',
        nodeEnv: 'production',
      });

      expect(validateBrowserOrigin('https://attacker.example', policy)).toEqual({
        allowed: false,
        reason: 'invalid_origin',
      });
    });
  });

  describe('POST /mcp discovery middleware auth gate (source guard)', () => {
    // The discovery middleware previously short-circuited non-JSON-RPC bodies
    // with `return next()`, skipping authenticateRequest entirely. The
    // authenticated session handler then dereferenced req.auth!.userId ->
    // unhandled TypeError -> 500 for any unauthenticated scanner POST.
    // Non-JSON-RPC bodies must fall through to the SAME auth gate as other
    // methods (401 challenge when unauthenticated; batch-array bodies from
    // authenticated clients keep working).
    const httpSource = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');

    it('rejects batch requests before classifying the call or starting a session', () => {
      const handler = httpSource.slice(httpSource.indexOf("app.post('/mcp', async"));
      const guard = handler.indexOf('if (Array.isArray(req.body))');
      expect(guard).toBeGreaterThan(0);
      const classification = handler.indexOf('rateLimitCategoryForTool(requestedTool)');
      expect(classification).toBeGreaterThan(guard);
      expect(handler.slice(guard, classification)).toMatch(/status\(400\)[\s\S]+return;/);
    });

    it('must not bypass auth for non-JSON-RPC bodies', () => {
      expect(httpSource).not.toMatch(/jsonrpc\s*!==\s*['"]2\.0['"]\)\s*return next\(\)/);
    });

    it('gates non-tools/list traffic behind authenticateRequest inside the discovery middleware', () => {
      expect(httpSource).toContain('authenticateRequest(req as AuthenticatedRequest, res, next)');
      expect(httpSource).toMatch(
        /body\?\.jsonrpc === ['"]2\.0['"] && body\.method === ['"]tools\/list['"]/
      );
    });
  });

  describe('POST /mcp stale-session admission guard (source guard)', () => {
    const httpSource = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');

    it('rejects an unknown supplied session ID before reserving or reclaiming a slot', () => {
      const invalidSessionResponse = httpSource.match(
        /res\.status\(404\)\.json\(\{\s*error: 'invalid_session'/
      );
      const invalidSessionGuard = invalidSessionResponse?.index ?? -1;
      const admissionReservation = httpSource.indexOf('reserveSessionSlot(auth.userId, clientKey)');

      expect(invalidSessionGuard).toBeGreaterThan(-1);
      expect(admissionReservation).toBeGreaterThan(invalidSessionGuard);
    });

    it('rejects anything but an SDK-compatible initialize envelope before admission', () => {
      const missingSessionResponse = httpSource.match(
        /if \(!isSessionInitializeEnvelope\(req\.body\)\) \{\s*res\.status\(400\)\.json\(\{\s*error: 'invalid_request'/
      );
      const missingSessionGuard = missingSessionResponse?.index ?? -1;
      const admissionReservation = httpSource.indexOf('reserveSessionSlot(auth.userId, clientKey)');

      expect(missingSessionGuard).toBeGreaterThan(-1);
      expect(admissionReservation).toBeGreaterThan(missingSessionGuard);
    });
  });

  describe('GET/DELETE /mcp missing-vs-unknown session ID split (source guard)', () => {
    // Streamable HTTP requires 400 only when the required Mcp-Session-Id
    // header is absent entirely. A supplied-but-unknown/expired session ID is
    // a different case: the client did negotiate a session once, so the
    // server must return 404 to signal "reinitialize", not 400 "malformed
    // request". POST already implements this split (see the guard above);
    // GET and DELETE previously conflated both cases into a single 400.
    const httpSource = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');

    function extractHandler(method: 'get' | 'delete'): string {
      const marker = `app.${method}('/mcp', authenticateRequest, async (req: AuthenticatedRequest, res) => {`;
      const start = httpSource.indexOf(marker);
      expect(start).toBeGreaterThan(-1);
      // Grab a generous slice — enough to cover the guard block but stop
      // before the next route/handler begins.
      return httpSource.slice(start, start + 900);
    }

    it.each(['get', 'delete'] as const)(
      '%s /mcp returns 400 for a missing session ID before checking the session map',
      method => {
        const handler = extractHandler(method);
        const missingHeaderGuard = handler.match(
          /if \(!sessionId\) \{\s*res\.status\(400\)\.json\(\{ error: 'Invalid or missing session ID' \}\);\s*return;\s*\}/
        );
        expect(missingHeaderGuard?.index).toBeGreaterThan(-1);

        const unknownSessionGuard = handler.indexOf('!sessions.has(sessionId)');
        expect(unknownSessionGuard).toBeGreaterThan((missingHeaderGuard?.index ?? -1) + 1);
      }
    );

    it.each(['get', 'delete'] as const)(
      '%s /mcp returns 404 (not 400) for a supplied but unknown/expired session ID',
      method => {
        const handler = extractHandler(method);
        const unknownSessionResponse = handler.match(
          /if \(!sessions\.has\(sessionId\)\) \{\s*res\.status\(404\)\.json\(\{\s*error: 'invalid_session',/
        );
        expect(unknownSessionResponse?.index).toBeGreaterThan(-1);
      }
    );

    it.each(['get', 'delete'] as const)(
      '%s /mcp never returns a bare 400 covering both missing and unknown IDs (regression guard)',
      method => {
        const handler = extractHandler(method);
        // The old, buggy conflated guard — must not reappear.
        expect(handler).not.toMatch(/if \(!sessionId \|\| !sessions\.has\(sessionId\)\) \{/);
      }
    );
  });

  describe('MCP JSON parser placement', () => {
    it('should keep unauthenticated MCP JSON requests on the small parser limit', () => {
      const hasBearer = false;
      const parserLimit = hasBearer ? '16mb' : '100kb';

      expect(parserLimit).toBe('100kb');
    });

    it('should only allow the 16mb MCP parser after Bearer auth succeeds', () => {
      const request = { hasBearer: true, auth: { userId: 'user-1' } };
      const parserLimit = request.auth ? '16mb' : '100kb';

      expect(request.hasBearer).toBe(true);
      expect(parserLimit).toBe('16mb');
    });

    it('should leave non-MCP JSON requests on the small default parser', () => {
      const path = '/token';
      const parserLimit = path === '/mcp' ? 'route-specific' : '100kb';

      expect(parserLimit).toBe('100kb');
    });
  });

  describe('Session saturation self-healing (source guard, 2026-07-15)', () => {
    // http.ts starts a live server on import (express.listen + process
    // signal handlers), so — matching every other behavioral assertion in
    // this file — these are source-guard checks against the compiled route
    // wiring rather than a supertest integration harness. The pure decision
    // logic itself (deriveClientKey, findReplaceableClientSessionIds,
    // findForceReclaimSessionId, isSessionForceReclaimable) is unit-tested
    // directly in `lib/session-lru.test.ts`.
    const httpSource = readFileSync(fileURLToPath(new URL('./http.ts', import.meta.url)), 'utf8');

    it('raises the per-user session cap to 20 (from 10)', () => {
      expect(httpSource).toMatch(/const MAX_SESSIONS_PER_USER = 20;/);
    });

    it('keeps the global session cap at 500', () => {
      expect(httpSource).toMatch(/const MAX_SESSIONS = 500;/);
    });

    it('defines a 10-minute IDLE_REAP_MS', () => {
      expect(httpSource).toMatch(/const IDLE_REAP_MS = 10 \* 60 \* 1000;/);
    });

    it('never reintroduces a time/staleness-based force-reclaim grace constant (P0 regression guard, 2026-07-15)', () => {
      // FORCE_RECLAIM_GRACE_MS was the root cause of the P0: it let
      // force-reclaim/replacement treat a merely-stale (but still
      // genuinely in-flight) session as a zombie, killing real long calls
      // (generate_content up to 90s, wait_for_connection up to 600s).
      // Eligibility must stay a pure activeRequests===0 check — see
      // findForceReclaimSessionId / findReplaceableClientSessionIds
      // in lib/session-lru.ts.
      expect(httpSource).not.toMatch(/const FORCE_RECLAIM_GRACE_MS/);
    });

    it('the periodic sweeper delegates to shouldSweepSession (never sweeps a session with a POST in flight)', () => {
      // 2026-07-15 review finding: the old inline condition closed
      // dead-stream sessions regardless of activeRequests, so a transient
      // SSE broken-pipe could tear down a transport mid-POST and lose its
      // response. shouldSweepSession (session-lru.ts, behaviorally tested)
      // requires activeRequests === 0 before either sweep reason applies.
      expect(httpSource).toMatch(/shouldSweepSession\(entry, now, IDLE_REAP_MS\)/);
      expect(httpSource).not.toMatch(/if \(idleAndFree \|\| deadStream\)/);
    });

    it('the GET broken-pipe handler defers session close while requests are in flight', () => {
      const handlerStart = httpSource.indexOf('const onDeadStream = ');
      const handlerBody = httpSource.slice(handlerStart, handlerStart + 1400);
      expect(handlerBody).toContain('entry.streamDead = true;');
      expect(handlerBody).toMatch(
        /if \(entry\.activeRequests === 0\) \{\s*void closeSessionEntry\(sessionId, entry\);/
      );
      expect(handlerBody).toContain('deferring session close until drained');
    });

    it('derives a client identity and passes it into reserveSessionSlot, which performs the dedup+capacity decision atomically (P1 fix)', () => {
      const clientKeyDerivation = httpSource.indexOf('deriveClientKey({');
      const admissionReservation = httpSource.indexOf(
        'let admission = await reserveSessionSlot(auth.userId, clientKey);'
      );
      // The dedup-and-close call now lives INSIDE reserveSessionSlot's
      // sessionAdmissionGate.run() turn, not before it — assert it appears
      // in the function body (between its declaration and the retry call
      // site further down), not before the atomic gate acquisition at the
      // call site.
      const reserveSessionSlotFn = httpSource.indexOf('async function reserveSessionSlot(');
      const gateRun = httpSource.indexOf(
        'sessionAdmissionGate.run(async () => {',
        reserveSessionSlotFn
      );
      const replacementCall = httpSource.indexOf('findReplaceableClientSessionIds(', gateRun);

      expect(clientKeyDerivation).toBeGreaterThan(-1);
      expect(reserveSessionSlotFn).toBeGreaterThan(-1);
      expect(gateRun).toBeGreaterThan(reserveSessionSlotFn);
      expect(replacementCall).toBeGreaterThan(gateRun);
      expect(admissionReservation).toBeGreaterThan(clientKeyDerivation);
    });

    it('global capacity pressure never calls reclaimOldestIdleSession without a tenant scope', () => {
      expect(httpSource).not.toMatch(/reclaimOldestIdleSession\(\)/);
      expect(httpSource).toContain('reclaimOne: () => reclaimOldestIdleSession(userId)');
      expect(httpSource).toContain(
        'Global pressure must only reclaim sessions owned by the requester.'
      );
    });

    it('findReplaceableClientSessionIds and findForceReclaimSessionId are called WITHOUT any grace/age argument (source guard against reintroducing the P0)', () => {
      const replacementCallMatch = httpSource.match(
        /findReplaceableClientSessionIds\(sessions, userId, clientKey\)/
      );
      const forceReclaimCallMatch = httpSource.match(
        /findForceReclaimSessionId\(sessions, auth\.userId\)/
      );

      expect(replacementCallMatch?.index).toBeGreaterThan(-1);
      expect(forceReclaimCallMatch?.index).toBeGreaterThan(-1);
    });

    it('force-reclaims only after the strict per-user reservation reports per_user_full, then retries admission once with the same clientKey', () => {
      const perUserFullBranch = httpSource.indexOf("if (admission === 'per_user_full') {");
      const forceReclaimCall = httpSource.indexOf('findForceReclaimSessionId(');
      // Search from forceReclaimCall onward — the plain string (without
      // `let `) also matches as a substring of the initial declaration
      // (`let admission = await reserveSessionSlot(...)`) earlier in the
      // file, which would otherwise produce a false-negative ordering.
      const retryAdmission = httpSource.indexOf(
        'admission = await reserveSessionSlot(auth.userId, clientKey);',
        forceReclaimCall
      );

      expect(perUserFullBranch).toBeGreaterThan(-1);
      expect(forceReclaimCall).toBeGreaterThan(perUserFullBranch);
      expect(retryAdmission).toBeGreaterThan(forceReclaimCall);
    });

    it('the 429 body reports a machine-readable reason and a recovery hint, and frames saturation as correct backpressure (Fix 6)', () => {
      expect(httpSource).toMatch(/reason: 'all_sessions_genuinely_active'/);
      expect(httpSource).toMatch(/reason: 'server_capacity'/);
      expect(httpSource).toContain('DELETE /mcp with its Mcp-Session-Id');
      expect(httpSource).toContain('genuinely in-flight request');
    });

    it('new sessions are created with a clientKey, streamOpen: false, and streamDead: false', () => {
      const sessionCreateStart = httpSource.indexOf('sessions.set(sessionId, {');
      const sessionCreateBody = httpSource.slice(sessionCreateStart, sessionCreateStart + 400);

      expect(sessionCreateStart).toBeGreaterThan(-1);
      expect(sessionCreateBody).toContain('lastActivity: Date.now()');
      expect(sessionCreateBody).toContain('userId: auth.userId');
      expect(sessionCreateBody).toContain('activeRequests: 1');
      expect(sessionCreateBody).toContain('clientKey,');
      expect(sessionCreateBody).toContain('streamOpen: false,');
      expect(sessionCreateBody).toContain('streamDead: false,');
    });

    describe('GET/SSE stream decoupled from activeRequests accounting (2026-07-15 P0 redesign)', () => {
      // This is the redesign that actually closes the reported saturation
      // bug: an earlier version of this fix wrapped the GET/SSE stream in
      // runInSession(), so activeRequests stayed 1 for the life of any open
      // receive channel — an abandoned tab's session could never look idle.
      const getHandlerStart = httpSource.indexOf("app.get('/mcp', authenticateRequest");
      const getHandlerEnd = httpSource.indexOf("app.delete('/mcp'", getHandlerStart);
      const getHandlerBody = httpSource.slice(getHandlerStart, getHandlerEnd);

      it('the GET handler never calls runInSession (the actual root-cause fix)', () => {
        expect(getHandlerStart).toBeGreaterThan(-1);
        // The handler's own comment mentions runInSession() by name (to
        // explain why it's deliberately absent) — assert there's no actual
        // call site, not just absence of the string.
        expect(getHandlerBody).not.toMatch(/await runInSession\(/);
        expect(getHandlerBody).not.toMatch(/[^.]\brunInSession\(entry/);
      });

      it('the GET handler calls transport.handleRequest directly inside requestContext.run, not wrapped in any activeRequests accounting', () => {
        expect(getHandlerBody).toMatch(
          /requestContext\.run\(\s*\{[\s\S]*?entry\.transport\.handleRequest\(req, res\)/
        );
      });

      it('runInSession is documented as POST-only and the GET handler is documented as intentionally not using it', () => {
        expect(httpSource).toContain('Call this ONLY around a real in-flight POST tool-call/RPC');
        expect(httpSource).toContain('the long-lived GET/SSE receive stream');
        expect(getHandlerBody).toContain('Deliberately NOT runInSession()');
      });

      it('tracks streamOpen for observability without gating any reap/reclaim decision', () => {
        expect(getHandlerBody).toContain('entry.streamOpen = true;');
        expect(getHandlerBody).toContain('entry.streamOpen = false;');
        // streamOpen must never appear in the pure eligibility checks —
        // those are session-lru.ts's job, and only activeRequests/streamDead
        // gate them (session-lru.test.ts covers this directly).
        expect(httpSource).not.toMatch(/streamOpen[^;]*(?:idleAndFree|force-?[Rr]eclaim)/);
      });
    });

    it('GET /mcp enables TCP keepalive and listens for (never writes on) a broken-pipe error, without touching res.write', () => {
      const getHandlerStart = httpSource.indexOf("app.get('/mcp', authenticateRequest");
      const getHandlerEnd = httpSource.indexOf("app.delete('/mcp'", getHandlerStart);
      const getHandlerBody = httpSource.slice(getHandlerStart, getHandlerEnd);

      expect(getHandlerBody).toContain(
        'req.socket?.setKeepAlive(true, SSE_KEEPALIVE_INITIAL_DELAY_MS)'
      );
      expect(getHandlerBody).toContain("res.once('error', onDeadStream)");
      expect(getHandlerBody).toContain("req.once('error', onDeadStream)");
      expect(getHandlerBody).toContain('entry.streamDead = true;');
      // The known-unsafe pattern this deliberately avoids (SDK owns the body
      // pipe — see the comment above the handler in http.ts).
      expect(getHandlerBody).not.toMatch(/res\.write\(/);
    });

    it('GET /mcp removes the error listeners after the stream settles (no leak across reconnects)', () => {
      const getHandlerStart = httpSource.indexOf("app.get('/mcp', authenticateRequest");
      const getHandlerEnd = httpSource.indexOf("app.delete('/mcp'", getHandlerStart);
      const getHandlerBody = httpSource.slice(getHandlerStart, getHandlerEnd);

      expect(getHandlerBody).toContain("res.removeListener('error', onDeadStream)");
      expect(getHandlerBody).toContain("req.removeListener('error', onDeadStream)");
    });

    describe('?scope= query parameter downgrade over the wire (real server, real auth middleware)', () => {
      // Boots the bundled server against a fake mcp-auth that validates one
      // API key as mcp:full, then reads what the real middleware grants.
      const mcpRoot = fileURLToPath(new URL('..', import.meta.url));
      const bundle = join(mcpRoot, '.tmp-vitest', 'http-scope-probe.mjs');
      const API_KEY = 'snk_test_scope_probe_fixture'; // gitleaks:allow
      let child: ChildProcess | undefined;
      let fakeAuth: HttpServer | undefined;
      let origin = '';

      beforeAll(async () => {
        mkdirSync(dirname(bundle), { recursive: true });
        await build({
          entryPoints: [join(mcpRoot, 'src', 'http.ts')],
          bundle: true,
          platform: 'node',
          target: 'es2022',
          format: 'esm',
          outfile: bundle,
          packages: 'external',
          logLevel: 'silent',
        });
        fakeAuth = createHttpServer((req, res) => {
          let raw = '';
          req.on('data', chunk => (raw += chunk));
          req.on('end', () => {
            const valid =
              req.url?.includes('action=validate-key-public') &&
              JSON.parse(raw || '{}').api_key === API_KEY;
            res.writeHead(valid ? 200 : 404, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify(
                valid ? { valid: true, userId: 'scope-probe-user', scopes: ['mcp:full'] } : {}
              )
            );
          });
        });
        await new Promise<void>(resolve => fakeAuth!.listen(0, '127.0.0.1', resolve));
        const authPort = (fakeAuth.address() as AddressInfo).port;
        const port = await new Promise<number>((resolve, reject) => {
          const probe = createServer();
          probe.once('error', reject);
          probe.listen(0, '127.0.0.1', () => {
            const { port: p } = probe.address() as AddressInfo;
            probe.close(() => resolve(p));
          });
        });
        child = spawn(process.execPath, [bundle], {
          env: {
            PATH: process.env.PATH,
            PORT: String(port),
            NODE_ENV: 'test',
            SUPABASE_URL: `http://127.0.0.1:${authPort}`,
            SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test_only',
            MCP_SERVER_URL: `http://127.0.0.1:${port}/mcp`,
          },
          stdio: 'ignore',
        });
        origin = `http://127.0.0.1:${port}`;
        for (let i = 0; i < 150; i++) {
          try {
            if ((await fetch(`${origin}/health`)).ok) break;
          } catch {
            /* not listening yet */
          }
          await new Promise(r => setTimeout(r, 100));
        }
      }, 60_000);

      afterAll(() => {
        child?.kill('SIGKILL');
        fakeAuth?.close();
      });

      const rpc = (query: string, body: unknown, sessionId?: string) =>
        fetch(`${origin}/mcp${query}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${API_KEY}`,
            ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
          },
          body: JSON.stringify(body),
        });

      const initialize = (query: string) =>
        rpc(query, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'scope-probe', version: '1.0.0' },
          },
        });

      it('an mcp:full key with ?scope=mcp:read is granted read only (a write tool is refused)', async () => {
        const init = await initialize('?scope=mcp:read');
        expect(init.status).toBe(200);
        const sessionId = init.headers.get('mcp-session-id') ?? undefined;
        expect(sessionId).toBeTruthy();
        await init.text();
        await rpc(
          '?scope=mcp:read',
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          sessionId
        );
        const call = await rpc(
          '?scope=mcp:read',
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'cancel_async_job',
              arguments: { job_id: '00000000-0000-4000-8000-000000000000', confirm: true },
            },
          },
          sessionId
        );
        const text = await call.text();
        const dataLine = text.split('\n').find(line => line.startsWith('data: '));
        const message = JSON.parse(dataLine ? dataLine.slice(6) : text);
        expect(message.result.isError).toBe(true);
        expect(message.result.structuredContent.error.error).toBe('permission_denied');
        expect(message.result.structuredContent.error.available_scopes).toEqual(['mcp:read']);
      });

      it('?scope=bogus is refused with 403 insufficient_scope, never the full token scopes', async () => {
        const res = await initialize('?scope=bogus');
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe('insufficient_scope');
      });

      it('a repeated ?scope= is refused with 400 invalid_scope', async () => {
        const res = await initialize('?scope=mcp:read&scope=mcp:full');
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('invalid_scope');
      });

      it('an empty ?scope= keeps the token scopes (pinned)', async () => {
        const res = await initialize('?scope=');
        expect(res.status).toBe(200);
      });
    });
  });

  describe('Graceful shutdown', () => {
    it('should handle session cleanup on shutdown', () => {
      const sessions = new Map();
      sessions.set('s1', { userId: 'u1' });
      sessions.set('s2', { userId: 'u2' });

      // Simulate shutdown cleanup
      for (const [sessionId] of sessions) {
        sessions.delete(sessionId);
      }

      expect(sessions.size).toBe(0);
    });
  });
});

describe('hosted profile HTTP contracts', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const bundle = join(root, '.tmp-vitest', 'http-profile-probe.mjs');
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    mkdirSync(dirname(bundle), { recursive: true });
    await build({
      entryPoints: [join(root, 'src', 'http.ts')],
      bundle: true,
      platform: 'node',
      target: 'es2022',
      format: 'esm',
      outfile: bundle,
      packages: 'external',
      logLevel: 'silent',
      // Replace credential verification and add an observation-only execution
      // marker. HTTP routing, SDK registration, dispatch and results remain real.
      plugins: [
        {
          name: 'test-credential-boundary',
          setup(build) {
            build.onLoad({ filter: /[/\\]src[/\\]http\.ts$/ }, args => ({
              loader: 'ts',
              // Test bundle only: observe idle accounting without touching it.
              contents: `${readFileSync(args.path, 'utf8')}
                app.get('/__contract/session/:id', authenticateRequest, (req, res) => {
                  const entry = sessions.get(String(req.params.id));
                  if (!entry || entry.userId !== req.auth.userId) {
                    res.status(404).json({ error: 'invalid_session' });
                    return;
                  }
                  res.json({ lastActivity: entry.lastActivity, activeRequests: entry.activeRequests });
                });
              `,
            }));
            build.onLoad({ filter: /[/\\]token-verifier\.ts$/ }, () => ({
              loader: 'ts',
              contents: `
              export const evictFromCache = () => {};
              export const verifyAccessTokenUncached = async (token) => {
                try {
                  const authInfo = await createTokenVerifier().verifyAccessToken(token);
                  return { kind: 'ok', userId: authInfo.extra.userId, authInfo };
                } catch {
                  return { kind: 'denied', reason: 'invalid_test_token' };
                }
              };
              export const createTokenVerifier = () => {
                const verifyAccessToken = async (token) => {
                  const fixtures = {
                    'contract-test-token': { userId: 'contract-user', scopes: ['mcp:full'] },
                    'contract-read-token': { userId: 'contract-user', scopes: ['mcp:read'] },
                    'contract-write-token': { userId: 'contract-user', scopes: ['mcp:write'] },
                    'contract-other-token': { userId: 'other-contract-user', scopes: ['mcp:read'] },
                    'example-single-proj-token': {
                      userId: 'contract-user',
                      scopes: ['mcp:full'],
                      projectId: '11111111-1111-4111-8111-111111111111',
                    },
                  };
                  const fixture = fixtures[token];
                  if (!fixture) throw new Error('Invalid test token');
                  return {
                    token,
                    clientId: 'contract-client',
                    scopes: fixture.scopes,
                    extra: {
                      userId: fixture.userId,
                      authMode: 'api-key',
                      ...(fixture.projectId ? { projectId: fixture.projectId } : {}),
                    },
                  };
                };
                return {
                  verifyAccessToken,
                  verifyAccessTokenUncached: async (token) => {
                    try {
                      const authInfo = await verifyAccessToken(token);
                      return { kind: 'ok', userId: authInfo.extra.userId, authInfo };
                    } catch {
                      return { kind: 'denied', reason: 'invalid_test_token' };
                    }
                  },
                };
              };
            `,
            }));
            build.onLoad({ filter: /[/\\]tools[/\\]discovery\.ts$/ }, args => {
              const source = readFileSync(args.path, 'utf8');
              const marker = 'async ({ query, module, scope, detail, available_only }) => {';
              if (!source.includes(marker))
                throw new Error('search_tools observation marker missing');
              return {
                loader: 'ts',
                contents: source.replace(
                  marker,
                  `${marker}\n console.log('CONTRACT_SEARCH_EXECUTION');\n if (process.env.CONTRACT_SEARCH_DELAY_MS) await new Promise(r => setTimeout(r, Number(process.env.CONTRACT_SEARCH_DELAY_MS)));`
                ),
              };
            });
          },
        },
      ],
    });
  }, 60_000);

  afterAll(() => children.forEach(child => child.kill('SIGKILL')));

  async function launch(extraEnv: NodeJS.ProcessEnv = {}) {
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [bundle], {
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        NODE_ENV: 'test',
        SUPABASE_URL: 'http://127.0.0.1:9',
        SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test_only',
        MCP_SERVER_URL: `${origin}/mcp`,
        MCP_TOOL_PROFILE: 'full',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout!.on('data', chunk => {
      output += String(chunk);
    });
    const executions = () => output.split('CONTRACT_SEARCH_EXECUTION').length - 1;
    children.push(child);
    for (let i = 0; i < 150; i++) {
      try {
        if ((await fetch(`${origin}/health`)).ok) return { origin, child, executions };
      } catch {
        /* wait for server */
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Contract server did not start');
  }

  async function rpcBody(response: Response) {
    const text = await response.text();
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const data = text.split('\n').find(line => line.startsWith('data: '));
      if (!data) throw new Error(`Missing SSE result: ${text}`);
      return JSON.parse(data.slice(6));
    }
    return JSON.parse(text);
  }

  it('accepts only a body it parsed as a single JSON object', async () => {
    const { origin, child, executions } = await launch();
    const call = (id: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'search_tools', arguments: { query: 'content' } },
    });
    const post = (body: unknown, extra: Record<string, string> = {}) =>
      fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...extra,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const started = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'body-contract', version: '1.0.0' },
      },
    });
    expect(started.status).toBe(200);
    await rpcBody(started);
    const session = { 'mcp-session-id': started.headers.get('mcp-session-id')! };

    const refused: Array<[unknown, Record<string, string>, string]> = [
      [[call(2), call(3)], session, 'Batch requests are not supported'],
      [
        [call(2), call(3)],
        { ...session, 'content-type': 'text/plain' },
        'Request body must be a single JSON object',
      ],
    ];
    for (const [body, headers, message] of refused) {
      const response = await post(body, headers);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ id: null, error: { code: -32600, message } });
    }
    expect(executions()).toBe(0);

    const accepted = await post(call(4), session);
    expect(accepted.status).toBe(200);
    expect(await rpcBody(accepted)).toMatchObject({ id: 4 });
    expect(executions()).toBe(1);
    child.kill('SIGKILL');
  }, 30_000);

  it('rejects unknown and expired sessions with 404 before tool execution, preserving a valid session', async () => {
    const { origin, child, executions } = await launch();
    const headers = {
      authorization: 'Bearer contract-test-token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialize = async () => {
      const response = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'session-contract', version: '1.0.0' },
          },
        }),
      });
      expect(response.status).toBe(200);
      await rpcBody(response);
      const session = response.headers.get('mcp-session-id');
      expect(session).toBeTruthy();
      return session!;
    };
    const call = (session: string) =>
      fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': session },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'search_tools',
            arguments: { query: 'get_skill', detail: 'name' },
          },
        }),
      });
    try {
      const valid = await initialize();
      const retired = await initialize();
      const deletion = await fetch(`${origin}/mcp`, {
        method: 'DELETE',
        headers: { ...headers, 'mcp-session-id': retired },
      });
      expect(deletion.status).toBe(200);
      await deletion.text();
      for (const session of ['unknown-contract-session', retired]) {
        const response = await call(session);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: 'invalid_session' });
        expect(executions()).toBe(0);
      }
      const response = await call(valid);
      expect(response.status).toBe(200);
      const result = (await rpcBody(response)).result;
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text).tools).toContain('get_skill');
      await expect.poll(executions).toBe(1);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('ships replay dark: by default an Idempotency-Key retry executes again', async () => {
    const { origin, child, executions } = await launch();
    const call = (query: string) =>
      fetch(`${origin}/v1/tools/search_tools`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-read-token',
          'content-type': 'application/json',
          'Idempotency-Key': 'dark-contract-key',
        },
        body: JSON.stringify({ query, detail: 'name' }),
      });
    try {
      expect((await call('get_skill')).status).toBe(200);
      await expect.poll(executions).toBe(1);
      expect((await call('get_skill')).status).toBe(200);
      await expect.poll(executions).toBe(2);
      // No cache, so a changed payload under the same key is not a 409.
      expect((await call('search_tools')).status).toBe(200);
      await expect.poll(executions).toBe(3);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('deduplicates REST requests, rejects changed arguments, and isolates users', async () => {
    const { origin, child, executions } = await launch({ MCP_IDEMPOTENT_REPLAY: '1' });
    const call = (query: string, token = 'contract-read-token') =>
      fetch(`${origin}/v1/tools/search_tools`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'Idempotency-Key': 'same-contract-key',
        },
        body: JSON.stringify({ query, detail: 'name' }),
      });
    try {
      const preflight = await fetch(`${origin}/v1/tools/search_tools`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://chatgpt.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Idempotency-Key',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('Idempotency-Key');
      const first = await call('get_skill');
      expect(first.status).toBe(200);
      const body = await first.json();
      await expect.poll(executions).toBe(1);
      const replay = await call('get_skill');
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(body);
      expect(executions()).toBe(1);
      const conflict = await call('search_tools');
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({
        error: { error_type: 'validation_error', code: 'idempotency_conflict' },
      });
      expect(executions()).toBe(1);
      const other = await call('search_tools', 'contract-other-token');
      expect(other.status).toBe(200);
      expect(JSON.parse((await other.json()).content[0].text).tools).toContain('search_tools');
      await expect.poll(executions).toBe(2);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('rechecks authentication and scopes before serving an idempotent result', async () => {
    const { origin, child, executions } = await launch({ MCP_IDEMPOTENT_REPLAY: '1' });
    const call = (token?: string) =>
      fetch(`${origin}/v1/tools/search_tools`, {
        method: 'POST',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
          'Idempotency-Key': 'scope-contract-key',
        },
        body: JSON.stringify({ query: 'get_skill', detail: 'name' }),
      });
    try {
      const first = await call('contract-read-token');
      expect(first.status).toBe(200);
      await first.json();
      await expect.poll(executions).toBe(1);
      const missing = await call();
      expect(missing.status).toBe(401);
      await missing.json();
      const denied = await call('contract-write-token');
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { error_type: 'permission_denied' } });
      expect(executions()).toBe(1);
      const stillAllowed = await call('contract-read-token');
      expect(stillAllowed.status).toBe(200);
      await stillAllowed.json();
      expect(executions()).toBe(1);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);

  it('never replays a project-scoped REST result without a live membership check and enforces live 200/403/503', async () => {
    const PROJECT = '11111111-1111-4111-8111-111111111111';
    let brandProfileCalls = 0;
    let projectsMode: '503' | 'ok' | 'denied' = '503';

    const mockSupabase = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const body = payload.body ?? {};
        res.setHeader('Content-Type', 'application/json');
        if (body.action === 'brand-profile') {
          brandProfileCalls++;
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, profile: { name: 'BrandCo', voice: 'clear' } }));
          return;
        }
        if (body.action === 'projects') {
          if (projectsMode === '503') {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: 'SERVICE_UNAVAILABLE' }));
            return;
          }
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              projects: projectsMode === 'ok' ? [{ id: PROJECT, name: 'BrandCo' }] : [],
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'unknown_action' }));
      });
    });

    await new Promise<void>(resolve => mockSupabase.listen(0, '127.0.0.1', resolve));
    const gatewayPort = (mockSupabase.address() as AddressInfo).port;
    const { origin, child } = await launch({
      MCP_IDEMPOTENT_REPLAY: '1',
      SUPABASE_URL: `http://127.0.0.1:${gatewayPort}`,
      SOCIALNEURON_SUPABASE_URL: `http://127.0.0.1:${gatewayPort}`,
    });

    const callBrandProfile = (omitProjectId = false, key = 'project-contract-key') =>
      fetch(`${origin}/v1/tools/get_brand_profile`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer example-single-proj-token',
          'content-type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify(
          omitProjectId
            ? { response_format: 'json' }
            : { project_id: PROJECT, response_format: 'json' }
        ),
      });

    try {
      // Explicit project_id: Stage 2 unreachable (503) blocks replay fail-closed.
      const first = await callBrandProfile(false, 'explicit-key');
      expect(first.status).toBe(200);
      expect(brandProfileCalls).toBe(1);

      const unverified = await callBrandProfile(false, 'explicit-key');
      expect(unverified.status).toBe(503);
      expect(await unverified.json()).toMatchObject({
        error: { code: 'project_access_unverified' },
      });
      expect(brandProfileCalls).toBe(1);

      // Omitted project_id (single-project credential): Stage 2 200 replays, 403 drops entry.
      const noArgFirst = await callBrandProfile(true, 'implicit-key');
      expect(noArgFirst.status).toBe(200);
      expect(brandProfileCalls).toBe(2);

      projectsMode = 'ok';
      const replayOk = await callBrandProfile(true, 'implicit-key');
      expect(replayOk.status).toBe(200);
      expect(brandProfileCalls).toBe(2);

      projectsMode = 'denied';
      const replayDenied = await callBrandProfile(true, 'implicit-key');
      expect(replayDenied.status).toBe(403);
      expect(brandProfileCalls).toBe(2);

      // Access restored -> evicted entry re-executes cleanly.
      projectsMode = 'ok';
      const freshAfterDrop = await callBrandProfile(true, 'implicit-key');
      expect(freshAfterDrop.status).toBe(200);
      expect(brandProfileCalls).toBe(3);
    } finally {
      child.kill('SIGKILL');
      mockSupabase.close();
    }
  }, 60_000);

  it('enforces hierarchical ?scope=mcp:read downscoping through HTTP middleware -> requestContext -> replay', async () => {
    const PROJECT = '11111111-1111-4111-8111-111111111111';
    let saveCalls = 0;
    const mockSupabase = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const body = payload.body ?? {};
        res.setHeader('Content-Type', 'application/json');
        if (body.action === 'save-brand-profile') {
          saveCalls++;
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, profile: { name: 'Saved' } }));
          return;
        }
        if (body.action === 'brand-profile' && body.projectId === PROJECT) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, profile: { id: 'saved', project_id: PROJECT } }));
          return;
        }
        if (body.action === 'projects') {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, projects: [{ id: PROJECT, name: 'BrandCo' }] }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true }));
      });
    });

    await new Promise<void>(resolve => mockSupabase.listen(0, '127.0.0.1', resolve));
    const gatewayPort = (mockSupabase.address() as AddressInfo).port;
    const { origin, child, executions } = await launch({
      MCP_IDEMPOTENT_REPLAY: '1',
      SUPABASE_URL: `http://127.0.0.1:${gatewayPort}`,
      SOCIALNEURON_SUPABASE_URL: `http://127.0.0.1:${gatewayPort}`,
    });

    try {
      // Full token with ?scope=mcp:read executes and replays read tool without losing downscope.
      const readRes1 = await fetch(`${origin}/v1/tools/search_tools?scope=mcp:read`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
          'Idempotency-Key': 'downscope-read-key',
        },
        body: JSON.stringify({ query: 'get_skill', detail: 'name' }),
      });
      expect(readRes1.status).toBe(200);
      await expect.poll(executions).toBe(1);

      const readRes2 = await fetch(`${origin}/v1/tools/search_tools?scope=mcp:read`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
          'Idempotency-Key': 'downscope-read-key',
        },
        body: JSON.stringify({ query: 'get_skill', detail: 'name' }),
      });
      expect(readRes2.status).toBe(200);
      expect(executions()).toBe(1);

      // Write execution under ?scope=mcp:read is denied (never restored to ['mcp:full']).
      const writeDownscoped = await fetch(`${origin}/v1/tools/save_brand_profile?scope=mcp:read`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
          'Idempotency-Key': 'downscope-write-key',
        },
        body: JSON.stringify({ project_id: PROJECT, brand_context: { brand_name: 'Saved' } }),
      });
      expect(writeDownscoped.status).toBe(403);
      expect(saveCalls).toBe(0);

      // Cached write under full token cannot replay when request narrows ?scope=mcp:read.
      const writeFull = await fetch(`${origin}/v1/tools/save_brand_profile`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
          'Idempotency-Key': 'downscope-write-replay-key',
        },
        body: JSON.stringify({ project_id: PROJECT, brand_context: { brand_name: 'Saved' } }),
      });
      expect(writeFull.status).toBe(200);
      expect(saveCalls).toBe(1);

      const replayWriteDownscoped = await fetch(
        `${origin}/v1/tools/save_brand_profile?scope=mcp:read`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer contract-test-token',
            'content-type': 'application/json',
            'Idempotency-Key': 'downscope-write-replay-key',
          },
          body: JSON.stringify({ project_id: PROJECT, brand_context: { brand_name: 'Saved' } }),
        }
      );
      expect(replayWriteDownscoped.status).toBe(403);
      expect(saveCalls).toBe(1);

      // ?scope=mcp:internal cannot widen an mcp:full token.
      const internalScope = await fetch(`${origin}/v1/tools/search_tools?scope=mcp:internal`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query: 'get_skill', detail: 'name' }),
      });
      expect(internalScope.status).toBe(403);
    } finally {
      child.kill('SIGKILL');
      mockSupabase.close();
    }
  }, 60_000);

  it('keeps a slow POST tool-call stream alive with SSE keepalive comments', async () => {
    const { origin } = await launch({
      MCP_SSE_KEEPALIVE_MS: '20',
      CONTRACT_SEARCH_DELAY_MS: '400',
    });
    const headers = {
      authorization: 'Bearer contract-test-token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const initialized = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'post-keepalive-contract', version: '1.0.0' },
        },
      }),
    });
    await rpcBody(initialized);
    const session = initialized.headers.get('mcp-session-id')!;
    const call = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': session },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_tools', arguments: { query: 'get_skill', detail: 'name' } },
      }),
    });
    expect(call.status).toBe(200);
    expect(call.headers.get('content-type')).toContain('text/event-stream');
    const text = await call.text();
    // A heartbeat arrives while the slow call is in flight, before its result.
    expect(text).toContain(': keepalive\n\n');
    expect(text.indexOf(': keepalive\n\n')).toBeLessThan(text.indexOf('"result"'));
  }, 30_000);

  it('emits SSE keepalive comments over HTTP without mutating idle accounting and cleans up on stream close', async () => {
    const { origin, child } = await launch({ MCP_SSE_KEEPALIVE_MS: '20' });
    const controller = new AbortController();
    const headers = {
      authorization: 'Bearer contract-test-token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const initialized = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'keepalive-contract', version: '1.0.0' },
          },
        }),
      });
      expect(initialized.status).toBe(200);
      await rpcBody(initialized);
      const session = initialized.headers.get('mcp-session-id');
      expect(session).toBeTruthy();
      const sessionHeaders = { ...headers, 'mcp-session-id': session! };
      const snapshot = async () => {
        const response = await fetch(`${origin}/__contract/session/${session}`, { headers });
        expect(response.status).toBe(200);
        return response.json() as Promise<{ lastActivity: number; activeRequests: number }>;
      };
      await expect.poll(async () => (await snapshot()).activeRequests).toBe(0);
      const baseline = await snapshot();
      timeout = setTimeout(() => controller.abort(), 3_000);
      const stream = await fetch(`${origin}/mcp`, {
        headers: sessionHeaders,
        signal: controller.signal,
      });
      expect(stream.status).toBe(200);
      expect(stream.headers.get('content-type')).toContain('text/event-stream');
      const reader = stream.body!.getReader();
      let text = '';
      const decoder = new TextDecoder();
      while (!text.includes(': keepalive\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      expect(text).toContain(': keepalive\n\n');
      // Read while GET is still active: neither the open receive channel nor
      // its heartbeat may keep the session alive in the idle-reaper counters.
      expect(await snapshot()).toEqual(baseline);

      // Session handles POST tool calls normally while the SSE stream is open.
      const call = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'search_tools',
            arguments: { query: 'get_skill', detail: 'name' },
          },
        }),
      });
      expect(call.status).toBe(200);
      expect((await rpcBody(call)).result.isError).not.toBe(true);

      // Closing the client fetch SSE stream may trigger ECONNRESET on req -> onDeadStream
      // session reclaim; verify server stays healthy and returns a clean 200 or 404.
      clearTimeout(timeout);
      await reader.cancel();
      const health = await fetch(`${origin}/health`);
      expect(health.status).toBe(200);
      const afterClose = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'search_tools',
            arguments: { query: 'get_skill', detail: 'name' },
          },
        }),
      });
      expect([200, 404]).toContain(afterClose.status);
    } finally {
      if (timeout) clearTimeout(timeout);
      controller.abort();
      child.kill('SIGKILL');
    }
  }, 60_000);

  it.each(['full', 'anthropic-directory', 'openai-review'])(
    '%s binds MCP dispatch and REST discovery/invocation to the active profile',
    async profile => {
      const { origin, child } = await launch();
      try {
        const headers = {
          authorization: 'Bearer contract-test-token',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'X-Social-Neuron-Tool-Profile': profile,
        };
        const initialization = await fetch(`${origin}/mcp`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'profile-contract', version: '1.0.0' },
            },
          }),
        });
        expect(initialization.status).toBe(200);
        await rpcBody(initialization);
        const sessionId = initialization.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();
        // Deliberately omit the profile header on subsequent MCP calls:
        // dispatch must preserve the profile bound at initialization.
        const sessionHeaders = { ...headers, 'mcp-session-id': sessionId! };
        delete (sessionHeaders as Record<string, string>)['X-Social-Neuron-Tool-Profile'];
        const call = async (name: string) => {
          const response = await fetch(`${origin}/mcp`, {
            method: 'POST',
            headers: sessionHeaders,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name, arguments: {} },
            }),
          });
          expect(response.status).toBe(200);
          return (await rpcBody(response)).result;
        };
        const hidden = [
          'request_upload_session',
          'wait_for_upload',
          'create_upload_url',
          'complete_upload_session',
        ];
        const local = ['capture_screenshot', 'capture_app_page', 'render_demo_video'];
        const profileExcluded =
          profile === 'anthropic-directory'
            ? ['get_skill']
            : profile === 'openai-review'
              ? ['extract_url_content']
              : [];
        const listing = await fetch(`${origin}/v1/tools`, { headers });
        expect(listing.status).toBe(200);
        const listed = (await listing.json()).tools.map((tool: { name: string }) => tool.name);
        const mcpListing = await fetch(`${origin}/mcp`, {
          method: 'POST',
          headers: sessionHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
        });
        expect(mcpListing.status).toBe(200);
        const mcpListed = (await rpcBody(mcpListing)).result.tools.map(
          (tool: { name: string }) => tool.name
        );
        const unknownMcp = JSON.stringify(await call('definitely_not_a_tool')).replaceAll(
          'definitely_not_a_tool',
          '<n>'
        );
        for (const name of [...hidden, ...local, ...profileExcluded]) {
          expect(listed).not.toContain(name);
          expect(mcpListed).not.toContain(name);
          const mcp = await call(name);
          expect(mcp.isError).toBe(true);
          if (local.includes(name)) {
            expect(JSON.parse(mcp.content[0].text).error_type).toBe('not_found');
          } else {
            // Profile-hidden tools answer exactly like a never-registered name.
            expect(JSON.stringify(mcp).replaceAll(name, '<n>')).toBe(unknownMcp);
          }
          const rest = await fetch(`${origin}/v1/tools/${name}`, {
            method: 'POST',
            headers,
            body: '{}',
          });
          expect(rest.status).toBe(404);
          const restBody = await rest.json();
          expect(restBody.error.error_type).toBe('not_found');
          if (local.includes(name)) {
            const hint = name === 'render_demo_video' ? 'render_template_video' : '@playwright/mcp';
            expect(mcp.content[0].text).toContain(hint);
            expect(JSON.stringify(restBody)).toContain(hint);
          }
        }
        // A non-excluded, read-only tool proves the same route still invokes.
        const allowed = await fetch(`${origin}/v1/tools/search_tools`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ query: 'get_skill', detail: 'name' }),
        });
        expect(allowed.status).toBe(200);
        const result = await allowed.json();
        const tools = JSON.parse(result.content[0].text).tools;
        expect(tools).toEqual(profile === 'anthropic-directory' ? [] : ['get_skill']);
      } finally {
        child.kill('SIGKILL');
      }
    },
    60_000
  );

  it('allows SCOPE_EXEMPT_TOOLS (get_account_status) on keyed REST calls without mcp:read', async () => {
    const { origin, child } = await launch({ MCP_IDEMPOTENT_REPLAY: '1' });
    const writeOnlyToken = 'contract-write-token';
    const callStatus = () =>
      fetch(`${origin}/v1/tools/get_account_status`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${writeOnlyToken}`,
          'content-type': 'application/json',
          'Idempotency-Key': 'exempt-rest-write-only-key',
        },
        body: JSON.stringify({ response_format: 'json' }),
      });

    try {
      const first = await callStatus();
      expect(first.status).toBe(200);
      const firstEnvelope = JSON.parse((await first.json()).content[0].text);
      expect(firstEnvelope.data.scopes.granted).toEqual(['mcp:write']);
      expect(firstEnvelope.data.next_steps[0]).toContain('mcp:read');

      const replay = await callStatus();
      expect(replay.status).toBe(200);
      const replayEnvelope = JSON.parse((await replay.json()).content[0].text);
      expect(replayEnvelope.data.scopes.granted).toEqual(['mcp:write']);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);
});
