import { randomBytes } from 'node:crypto';
import { hasScope, SCOPE_EXEMPT_TOOLS, TOOL_SCOPES } from '../auth/scopes.js';
import { canonicalJson } from './canonical-json.js';
import { callEdgeFunction } from './edge-function.js';
import {
  ExecutionProvenanceCollector,
  getActiveProvenanceCollector,
  provenanceContext,
  type ExecutionProvenance,
  type KnownExecutionProvenance,
} from './provenance-context.js';
import {
  getDefaultUserId,
  getTransportCredentialSnapshot,
  resolveProjectStrict,
  type TransportCredentialSnapshot,
} from './supabase.js';
import {
  evictFromCache,
  verifyAccessTokenUncached,
  type UncachedTokenVerificationResult,
} from './token-verifier.js';
import { toolError } from './tool-error.js';

export class IdempotencyConflictError extends Error {
  readonly status = 409;
  readonly code = 'idempotency_conflict';
  constructor() {
    super('Idempotency key was already used for a different request.');
  }
}

export class IdempotencyCapacityError extends Error {
  readonly status = 503;
  readonly code = 'idempotency_capacity';
  constructor() {
    super('Idempotency capacity reached; retry after active requests finish.');
  }
}

export class IdempotencyInputError extends Error {
  readonly status = 400;
  readonly code = 'invalid_idempotency_payload';
  constructor(message = 'Idempotency payload cannot be canonicalized.') {
    super(message);
  }
}

/** The caller lost access to the project or provenance could not be verified. */
export class IdempotencyAccessError extends Error {
  readonly status = 403;
  readonly code = 'project_access_revoked';
  constructor(message = 'Project access was revoked; the cached result is not available.') {
    super(message);
  }
}

/** Live access could not be confirmed, so the cached result is withheld. */
export class IdempotencyAccessUnavailableError extends Error {
  readonly status = 503;
  readonly code = 'project_access_unverified';
  constructor() {
    super('Could not confirm project access; retry shortly.');
  }
}

export type ReplayAccess = 'ok' | 'denied' | 'unavailable';

const STAGE2_DENIED_STATUSES = new Set([401, 402, 403, 404]);

export interface AuthorizeReplayContext {
  toolName: string;
  requiredScope?: string;
  ownerUserId: string;
  snapshot?: TransportCredentialSnapshot;
  verifyTokenUncached?: (token: string) => Promise<UncachedTokenVerificationResult>;
}

/**
 * Unconditional two-stage replay authorization:
 * - Stage 1 (all replays, including project-independent): uncached direct
 *   credential/entitlement/owner/hierarchical-scope/credential-project check
 *   via mcp-auth (bypassing tokenValidationCache and mcp-gateway validationCache).
 * - Stage 2 (project-scoped only): live Postgres project membership lookup via
 *   mcp-data/projects enforcing strict HTTP 200 + schema validation.
 */
export async function authorizeReplay(
  provenance: ExecutionProvenance,
  context: AuthorizeReplayContext
): Promise<ReplayAccess> {
  if (provenance.kind === 'unknown') return 'denied';

  try {
    const snap = context.snapshot ?? getTransportCredentialSnapshot();
    if (!snap.validContext) {
      return snap.transport === 'http' ? 'denied' : 'unavailable';
    }
    if (!snap.token) {
      return snap.transport === 'http' ? 'denied' : 'unavailable';
    }
    if (!snap.userId || snap.userId !== context.ownerUserId) {
      return 'denied';
    }

    const verifier = context.verifyTokenUncached ?? (t => verifyAccessTokenUncached(t));
    const stage1 = await verifier(snap.token);
    if (stage1.kind === 'denied') {
      evictFromCache(snap.token);
      return 'denied';
    }
    if (stage1.kind !== 'ok' || !stage1.authInfo) {
      return 'unavailable';
    }

    const liveAuth = stage1.authInfo;
    const liveUserId = stage1.userId ?? (liveAuth.extra?.userId as string | undefined) ?? undefined;
    if (!liveUserId || liveUserId !== context.ownerUserId) {
      evictFromCache(snap.token);
      return 'denied';
    }

    const scopeExempt = SCOPE_EXEMPT_TOOLS.has(context.toolName);
    if (context.requiredScope && !scopeExempt) {
      const snapAllows = hasScope(snap.scopes, context.requiredScope);
      const liveAllows = hasScope(liveAuth.scopes, context.requiredScope);
      if (!snapAllows || !liveAllows) {
        evictFromCache(snap.token);
        return 'denied';
      }
    }

    if (provenance.kind === 'project-scoped') {
      const liveProjectId = (liveAuth.extra?.projectId as string | undefined) ?? null;
      const liveProjectIds = (liveAuth.extra?.projectIds as string[] | undefined) ?? null;
      for (const pid of provenance.projectIds) {
        if (liveProjectIds !== null) {
          if (!liveProjectIds.includes(pid)) {
            evictFromCache(snap.token);
            return 'denied';
          }
        } else if (liveProjectId !== null && liveProjectId !== pid) {
          evictFromCache(snap.token);
          return 'denied';
        }
      }
    }

    if (provenance.kind === 'project-independent') {
      return 'ok';
    }

    // Stage 2: Live Postgres project membership check for every touched project.
    const response = await callEdgeFunction<{
      success?: unknown;
      projects?: unknown;
    }>(
      'mcp-data',
      { action: 'projects', userId: liveUserId, user_id: liveUserId },
      { timeoutMs: 10_000, skipProjectIdEnrichment: true }
    );

    if (response.failure) {
      if (response.failure.kind === 'http' && STAGE2_DENIED_STATUSES.has(response.failure.status)) {
        if (response.failure.status === 401 || response.failure.status === 402) {
          evictFromCache(snap.token);
        }
        return 'denied';
      }
      return 'unavailable';
    }

    if (response.status !== 200 || response.error !== null) {
      return 'unavailable';
    }
    const body = response.data as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return 'unavailable';
    }
    if (body.success !== true || !Array.isArray(body.projects)) {
      return 'unavailable';
    }

    const accessibleIds = new Set<string>();
    for (const item of body.projects) {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        typeof (item as { id?: unknown }).id !== 'string' ||
        (item as { id: string }).id.length === 0
      ) {
        return 'unavailable';
      }
      accessibleIds.add((item as { id: string }).id);
    }

    for (const pid of provenance.projectIds) {
      if (!accessibleIds.has(pid)) return 'denied';
    }
    return 'ok';
  } catch {
    return 'unavailable';
  }
}

/**
 * Legacy single-project live membership helper preserved for direct callers.
 * New replay code paths MUST use {@link authorizeReplay}.
 */
export async function liveProjectAccess(projectId: string): Promise<ReplayAccess> {
  if (!projectId) return 'denied';
  const snap = getTransportCredentialSnapshot();
  if (!snap.validContext || !snap.userId) return 'denied';
  return authorizeReplay(
    { kind: 'project-scoped', projectIds: [projectId] },
    { toolName: 'live_project_access', ownerUserId: snap.userId, snapshot: snap }
  );
}

/**
 * Ship dark: replaying a cached result is on only when MCP_IDEMPOTENT_REPLAY=1.
 * Read per call so the flag flips without a build.
 *
 * Off is not a no-op for a keyed call: the REST Idempotency-Key header is still
 * validated (a malformed key is still a 400), and withToolIdempotency still
 * resolves the project and the user before executing. Only the cache (lookup,
 * conflict, capacity and replay) is skipped.
 */
export function idempotentReplayEnabled(): boolean {
  return process.env.MCP_IDEMPOTENT_REPLAY === '1';
}

const NO_STORE = Symbol('idempotency.noStore');

/**
 * Mark a result as not replayable (for example a carousel whose every image job
 * failed): it is returned to this caller, but a retry with the same key runs
 * again instead of replaying the failure. The marker never serializes.
 */
export function noStoreIf<T extends object>(condition: boolean, result: T): T {
  if (condition) Object.defineProperty(result, NO_STORE, { value: true, enumerable: false });
  return result;
}

export function isNoStore(result: unknown): boolean {
  return Boolean(result && typeof result === 'object' && NO_STORE in result);
}

/** Complete store eligibility predicate combining known provenance + non-error checks. */
export function shouldStoreIdempotencyResult(
  result: unknown,
  provenance: ExecutionProvenance
): boolean {
  if (provenance.kind === 'unknown') return false;
  if (isNoStore(result)) return false;
  if (result && typeof result === 'object') {
    const obj = result as { isError?: unknown; ok?: unknown };
    if (obj.isError === true || obj.ok === false) return false;
  }
  return true;
}

type PendingSettlement<T> =
  | { kind: 'stored'; entry: CompletedEntry<T>; provenance: KnownExecutionProvenance; value: T }
  | { kind: 'no-store-known'; provenance: KnownExecutionProvenance; value: T }
  | { kind: 'no-store-unknown' }
  | { kind: 'rejected-known'; provenance: KnownExecutionProvenance; error: unknown }
  | { kind: 'rejected-unknown' }
  | { kind: 'replaced' };

interface PendingEntry<T = unknown> {
  readonly kind: 'pending';
  readonly identity: string;
  readonly userId: string;
  readonly digest: string;
  readonly createdAt: number;
  readonly pendingExpiresAt: number;
  lastAccessAt: number;
  readonly promise: Promise<PendingSettlement<T>>;
  settleWaitersOnce(outcome: PendingSettlement<T>): void;
}

interface CompletedEntry<T = unknown> {
  readonly kind: 'completed';
  readonly identity: string;
  readonly userId: string;
  readonly digest: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  lastAccessAt: number;
  readonly value: T;
  readonly provenance: KnownExecutionProvenance;
}

type CacheEntry<T = unknown> = PendingEntry<T> | CompletedEntry<T>;

export type ReplayAuthorizer = (
  provenance: ExecutionProvenance,
  context: AuthorizeReplayContext
) => Promise<ReplayAccess>;

export interface IdempotencyRunOptions {
  projectScope?: string;
  toolName?: string;
  requiredScope?: string;
  expectedWrapperProjectId?: string;
  explicitToolProjectIndependent?: boolean;
  verifyTokenUncached?: (token: string) => Promise<UncachedTokenVerificationResult>;
  authorizeReplay?: ReplayAuthorizer;
}

const SIPHASH_MASK64 = 0xffffffffffffffffn;

function rotl64(value: bigint, bits: bigint): bigint {
  return ((value << bits) | (value >> (64n - bits))) & SIPHASH_MASK64;
}

/**
 * Standard Aumasson & Bernstein SipHash-2-4-128 (16-byte key -> 32-char hex).
 * Used as an ephemeral in-memory cache/payload-equality PRF, never for passwords.
 */
export function sipHash24_128(key: Buffer, msg: Uint8Array): string {
  if (key.length !== 16) {
    throw new Error('SipHash key must be 16 bytes.');
  }
  const buf = Buffer.isBuffer(msg) ? msg : Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength);
  const k0 = key.readBigUInt64LE(0);
  const k1 = key.readBigUInt64LE(8);
  let v0 = 0x736f6d6570736575n ^ k0;
  let v1 = 0x646f72616e646f6dn ^ k1 ^ 0xeen;
  let v2 = 0x6c7967656e657261n ^ k0;
  let v3 = 0x7465646279746573n ^ k1;

  const sipRound = (): void => {
    v0 = (v0 + v1) & SIPHASH_MASK64;
    v1 = rotl64(v1, 13n);
    v1 ^= v0;
    v0 = rotl64(v0, 32n);
    v2 = (v2 + v3) & SIPHASH_MASK64;
    v3 = rotl64(v3, 16n);
    v3 ^= v2;
    v0 = (v0 + v3) & SIPHASH_MASK64;
    v3 = rotl64(v3, 21n);
    v3 ^= v0;
    v2 = (v2 + v1) & SIPHASH_MASK64;
    v1 = rotl64(v1, 17n);
    v1 ^= v2;
    v2 = rotl64(v2, 32n);
  };

  const end = buf.length - (buf.length % 8);
  for (let i = 0; i < end; i += 8) {
    const m = buf.readBigUInt64LE(i);
    v3 ^= m;
    sipRound();
    sipRound();
    v0 ^= m;
  }

  let tail = BigInt(buf.length & 0xff) << 56n;
  for (let i = end; i < buf.length; i++) {
    tail |= BigInt(buf[i]!) << BigInt((i - end) * 8);
  }
  v3 ^= tail;
  sipRound();
  sipRound();
  v0 ^= tail;

  v2 ^= 0xeen;
  sipRound();
  sipRound();
  sipRound();
  sipRound();

  const out = Buffer.allocUnsafe(16);
  out.writeBigUInt64LE(v0 ^ v1 ^ v2 ^ v3, 0);

  v1 ^= 0xddn;
  sipRound();
  sipRound();
  sipRound();
  sipRound();
  out.writeBigUInt64LE(v0 ^ v1 ^ v2 ^ v3, 8);

  return out.toString('hex');
}

/** Process-local retry protection; a restart clears it. Active pending work is never evicted by LRU. */
export class IdempotencyCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly digestKey = randomBytes(32);
  private readonly ttlMs: number;
  private readonly pendingTtlMs: number;
  private readonly maxEntries: number;
  private readonly maxEntriesPerUser: number;
  private readonly now: () => number;
  private readonly defaultAuthorizer: ReplayAuthorizer;

  constructor(
    options: {
      ttlMs?: number;
      pendingTtlMs?: number;
      maxEntries?: number;
      maxEntriesPerUser?: number;
      now?: () => number;
      authorizeReplay?: ReplayAuthorizer;
    } = {}
  ) {
    this.ttlMs = options.ttlMs ?? 15 * 60_000;
    this.pendingTtlMs = options.pendingTtlMs ?? 15 * 60_000;
    this.maxEntries = options.maxEntries ?? 1_000;
    this.maxEntriesPerUser = options.maxEntriesPerUser ?? 100;
    this.now = options.now ?? Date.now;
    this.defaultAuthorizer = options.authorizeReplay ?? authorizeReplay;
    if (
      !Number.isFinite(this.ttlMs) ||
      this.ttlMs <= 0 ||
      !Number.isFinite(this.pendingTtlMs) ||
      this.pendingTtlMs <= 0 ||
      !Number.isInteger(this.maxEntries) ||
      this.maxEntries <= 0 ||
      !Number.isInteger(this.maxEntriesPerUser) ||
      this.maxEntriesPerUser <= 0
    ) {
      throw new Error('Idempotency cache bounds must be positive.');
    }
  }

  private readonly rejections = { per_user: 0, global: 0 };

  /** 503 capacity refusals since start, by which bound refused. */
  get capacityRejections(): Readonly<{ per_user: number; global: number }> {
    return { ...this.rejections };
  }

  // Count and log every 503 so capacity pressure is visible before callers
  // complain. The log line carries no user id, key or payload.
  private capacityRejected(bound: 'per_user' | 'global'): IdempotencyCapacityError {
    this.rejections[bound] += 1;
    console.error(
      JSON.stringify({
        event: 'idempotency_capacity_rejected',
        bound,
        total: this.rejections[bound],
        entries: this.entries.size,
      })
    );
    return new IdempotencyCapacityError();
  }

  private sweepExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.kind === 'completed') {
        if (entry.expiresAt <= now) {
          this.entries.delete(id);
        }
      } else if (entry.pendingExpiresAt <= now) {
        this.entries.delete(id);
        // Unblock already-joined waiters immediately when a hung original times out.
        entry.settleWaitersOnce({ kind: 'replaced' });
      }
    }
  }

  private ensureCapacity(owner: string): void {
    const userCounts = new Map<string, number>();
    for (const entry of this.entries.values()) {
      userCounts.set(entry.userId, (userCounts.get(entry.userId) ?? 0) + 1);
    }

    if ((userCounts.get(owner) ?? 0) >= this.maxEntriesPerUser) {
      const userEvict = [...this.entries].find(
        ([, entry]) => entry.userId === owner && entry.kind === 'completed'
      );
      if (!userEvict) throw this.capacityRejected('per_user');
      this.entries.delete(userEvict[0]);
      userCounts.set(owner, (userCounts.get(owner) ?? 1) - 1);
    }

    if (this.entries.size >= this.maxEntries) {
      const heavyThreshold = Math.max(1, Math.ceil(this.maxEntriesPerUser / 2));
      const heavyEvict = [...this.entries].find(
        ([, entry]) =>
          entry.kind === 'completed' && (userCounts.get(entry.userId) ?? 0) > heavyThreshold
      );
      // Never evict another tenant holding <= heavyThreshold entries: fall back
      // only to the caller's own completed entries, else fail closed with 503.
      const fallbackEvict =
        heavyEvict ??
        [...this.entries].find(([, entry]) => entry.kind === 'completed' && entry.userId === owner);
      if (!fallbackEvict) throw this.capacityRejected('global');
      this.entries.delete(fallbackEvict[0]);
    }
  }

  private touchLru(entry: CompletedEntry, now: number): void {
    entry.lastAccessAt = now;
    this.entries.delete(entry.identity);
    this.entries.set(entry.identity, entry);
  }

  // Ephemeral keyed SipHash-2-4-128 x 2 (256-bit) cache/payload-equality fingerprint;
  // never stored, transmitted, or used for password hashing.
  private digestKeyed(value: unknown): string {
    const bytes = Buffer.from(canonicalJson(value), 'utf8');
    return (
      sipHash24_128(this.digestKey.subarray(0, 16), bytes) +
      sipHash24_128(this.digestKey.subarray(16, 32), bytes)
    );
  }

  async run<T>(
    userId: string,
    toolName: string,
    key: string,
    args: unknown,
    execute: () => Promise<T>,
    options: IdempotencyRunOptions | string = {}
  ): Promise<T> {
    if (!idempotentReplayEnabled()) return execute();
    if (!userId || !toolName || !key || key.length > 256) {
      throw new Error('Invalid idempotency identity or key.');
    }

    const opts: IdempotencyRunOptions =
      typeof options === 'string' ? { projectScope: options } : options;
    const projectScope = opts.projectScope ?? '';
    const canonicalToolName = opts.toolName ?? toolName;
    const authorizer = opts.authorizeReplay ?? this.defaultAuthorizer;
    const parentCollector = getActiveProvenanceCollector();

    // Fail closed if an HTTP RequestContext exists but lacks valid identity/token.
    const snap = getTransportCredentialSnapshot();
    if (snap.transport === 'http' && !snap.validContext) {
      throw new IdempotencyAccessError('Could not verify credentials for idempotent request.');
    }

    let identity: string;
    let owner: string;
    let digest: string;
    try {
      identity = this.digestKeyed([userId, projectScope, toolName, key]);
      owner = this.digestKeyed(['owner', userId]);
      digest = this.digestKeyed(args);
    } catch (error) {
      throw new IdempotencyInputError(
        error instanceof Error ? error.message : 'Idempotency payload cannot be canonicalized.'
      );
    }

    const runAuthorization = (provenance: ExecutionProvenance): Promise<ReplayAccess> =>
      authorizer(provenance, {
        toolName: canonicalToolName,
        requiredScope: opts.requiredScope,
        ownerUserId: userId,
        snapshot: snap,
        verifyTokenUncached: opts.verifyTokenUncached,
      });

    while (true) {
      const now = this.now();
      this.sweepExpired(now);
      const existing = this.entries.get(identity);

      if (!existing) {
        this.ensureCapacity(owner);

        let resolveOutcome!: (outcome: PendingSettlement<T>) => void;
        const promise = new Promise<PendingSettlement<T>>(resolve => {
          resolveOutcome = resolve;
        });
        let settled = false;
        const pending: PendingEntry<T> = {
          kind: 'pending',
          identity,
          userId: owner,
          digest,
          createdAt: now,
          pendingExpiresAt: now + this.pendingTtlMs,
          lastAccessAt: now,
          promise,
          settleWaitersOnce(outcome) {
            if (settled) return;
            settled = true;
            resolveOutcome(outcome);
          },
        };
        this.entries.set(identity, pending);

        const collector = new ExecutionProvenanceCollector({
          expectedWrapperProjectId: opts.expectedWrapperProjectId,
          explicitToolProjectIndependent: opts.explicitToolProjectIndependent,
        });

        try {
          const result = await provenanceContext.run(collector, execute);
          const provenance = collector.freeze();
          const stillMine = this.entries.get(identity) === pending;

          if (!stillMine) {
            pending.settleWaitersOnce({ kind: 'replaced' });
            parentCollector?.mergePartialFromChild(collector);
            return result;
          }

          if (shouldStoreIdempotencyResult(result, provenance)) {
            const knownProvenance = provenance as KnownExecutionProvenance;
            const completedAt = this.now();
            const completed: CompletedEntry<T> = {
              kind: 'completed',
              identity,
              userId: owner,
              digest,
              createdAt: completedAt,
              expiresAt: completedAt + this.ttlMs,
              lastAccessAt: completedAt,
              value: result,
              provenance: knownProvenance,
            };
            this.entries.set(identity, completed);
            pending.settleWaitersOnce({
              kind: 'stored',
              entry: completed,
              provenance: knownProvenance,
              value: result,
            });
            parentCollector?.mergePartialFromChild(collector);
            return result;
          }

          this.entries.delete(identity);
          if (provenance.kind === 'unknown') {
            pending.settleWaitersOnce({ kind: 'no-store-unknown' });
            parentCollector?.mergePartialFromChild(collector);
            return result;
          }

          pending.settleWaitersOnce({
            kind: 'no-store-known',
            provenance,
            value: result,
          });
          parentCollector?.mergePartialFromChild(collector);
          return result;
        } catch (err) {
          const provenance = collector.freeze();
          if (this.entries.get(identity) === pending) {
            this.entries.delete(identity);
          }
          parentCollector?.mergePartialFromChild(collector);
          if (provenance.kind === 'unknown') {
            pending.settleWaitersOnce({ kind: 'rejected-unknown' });
          } else {
            pending.settleWaitersOnce({
              kind: 'rejected-known',
              provenance,
              error: err,
            });
          }
          throw err;
        }
      }

      if (existing.digest !== digest) {
        throw new IdempotencyConflictError();
      }

      let targetCompleted: CompletedEntry<unknown>;

      if (existing.kind === 'pending') {
        const outcome = await (existing as PendingEntry<T>).promise;

        if (outcome.kind === 'replaced') {
          continue;
        }
        if (outcome.kind === 'no-store-unknown') {
          parentCollector?.markUnknown('nested_unknown');
          throw new IdempotencyAccessError('Could not verify project access for this request.');
        }
        if (outcome.kind === 'rejected-unknown') {
          parentCollector?.markUnknown('nested_rejected_unknown');
          throw new IdempotencyAccessError('Could not verify project access for this request.');
        }
        if (outcome.kind === 'no-store-known') {
          const access = await runAuthorization(outcome.provenance);
          if (access === 'denied') {
            parentCollector?.mergeProvenance(outcome.provenance);
            parentCollector?.markUnknown('nested_denied');
            throw new IdempotencyAccessError('Could not verify project access for this request.');
          }
          if (access !== 'ok') {
            parentCollector?.markUnknown('nested_unavailable');
            throw new IdempotencyAccessUnavailableError();
          }
          parentCollector?.mergeProvenance(outcome.provenance);
          return outcome.value;
        }
        if (outcome.kind === 'rejected-known') {
          const access = await runAuthorization(outcome.provenance);
          if (access === 'denied') {
            parentCollector?.mergeProvenance(outcome.provenance);
            parentCollector?.markUnknown('nested_rejected_denied');
            throw new IdempotencyAccessError('Could not verify project access for this request.');
          }
          if (access !== 'ok') {
            parentCollector?.markUnknown('nested_rejected_unavailable');
            throw new IdempotencyAccessUnavailableError();
          }
          parentCollector?.mergeProvenance(outcome.provenance);
          throw outcome.error;
        }

        targetCompleted = outcome.entry;
      } else {
        targetCompleted = existing;
      }

      if (targetCompleted.digest !== digest) {
        throw new IdempotencyConflictError();
      }

      const access = await runAuthorization(targetCompleted.provenance);
      if (access === 'denied') {
        if (this.entries.get(identity) === targetCompleted) {
          this.entries.delete(identity);
        }
        throw new IdempotencyAccessError();
      }
      if (access !== 'ok') {
        throw new IdempotencyAccessUnavailableError();
      }

      // Synchronous post-await validation: no further awaits permitted before return.
      const current = this.entries.get(identity);
      if (current !== targetCompleted) {
        continue;
      }
      const checkNow = this.now();
      if (current.expiresAt <= checkNow) {
        this.entries.delete(identity);
        continue;
      }
      this.touchLru(current, checkNow);
      parentCollector?.mergeProvenance(current.provenance);
      return current.value as T;
    }
  }
}

export const idempotencyCache = new IdempotencyCache();

/** Re-check credential + project access on every replay; bind digest to active transport snapshot. */
export async function withToolIdempotency<T>(
  toolName: string,
  args: { request_id?: string; project_id?: string },
  execute: () => Promise<T>,
  options: {
    requiredScope?: string;
    verifyTokenUncached?: (token: string) => Promise<UncachedTokenVerificationResult>;
    authorizeReplay?: ReplayAuthorizer;
  } = {}
): Promise<T | ReturnType<typeof toolError>> {
  if (!args.request_id) return execute();

  const snap = getTransportCredentialSnapshot();
  if (snap.transport === 'http' && !snap.validContext) {
    return toolError('permission_denied', 'Authentication required.');
  }

  const project = await resolveProjectStrict(args.project_id);
  if (!project.projectId) {
    return toolError('permission_denied', project.error ?? 'Project access denied.');
  }

  const userId =
    snap.userId ?? (snap.transport === 'stdio' ? await getDefaultUserId().catch(() => null) : null);
  if (!userId) {
    return toolError('permission_denied', 'Authentication required.');
  }

  const requiredScope = options.requiredScope ?? TOOL_SCOPES[toolName];

  try {
    return await idempotencyCache.run(
      userId,
      toolName,
      args.request_id,
      {
        toolName,
        args: { ...args, project_id: project.projectId },
        projectId: project.projectId,
        credentialProjectId: snap.projectId,
        projectIds: snap.projectIds ? [...snap.projectIds].sort() : null,
        scopes: [...snap.scopes].sort(),
      },
      execute,
      {
        projectScope: project.projectId,
        toolName,
        requiredScope,
        expectedWrapperProjectId: project.projectId,
        verifyTokenUncached: options.verifyTokenUncached,
        authorizeReplay: options.authorizeReplay,
      }
    );
  } catch (error) {
    if (error instanceof IdempotencyConflictError || error instanceof IdempotencyInputError) {
      return toolError('validation_error', error.message, {
        details: { code: error.code, status: error.status },
      });
    }
    if (error instanceof IdempotencyCapacityError) {
      return toolError('rate_limited', error.message, {
        details: { code: error.code, status: error.status },
      });
    }
    if (error instanceof IdempotencyAccessError) {
      return toolError('permission_denied', error.message, {
        details: { code: error.code, status: error.status },
      });
    }
    if (error instanceof IdempotencyAccessUnavailableError) {
      return toolError('upstream_error', error.message, {
        details: { code: error.code, status: error.status },
      });
    }
    throw error;
  }
}
