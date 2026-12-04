import { createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { canonicalJson, sha256Hex } from './canonical-json.js';

/** Wire tools/list entries: every supplied field is sealed, including extensions. */
export interface WireToolMetadata {
  name: string;
  [field: string]: unknown;
}

/** Separate signed envelope; the build:lock v2 artifact is intentionally unchanged. */
export interface SignedToolLockEpoch {
  version: 1;
  epoch: string;
  tools: Record<string, string>;
  signature: string;
}

export interface ToolLockIssue {
  code:
    | 'invalid_signature'
    | 'invalid_metadata'
    | 'duplicate_tool_name'
    | 'hash_mismatch'
    | 'unknown_tool'
    | 'missing_tool';
  tool?: string;
}

export interface ToolLockVerification {
  ok: boolean;
  errors: ToolLockIssue[];
  warnings: ToolLockIssue[];
}

type SigningKey = KeyObject | string | Buffer;
const DOMAIN = 'socialneuron.tools-list.epoch.v1';

function payload(lock: Pick<SignedToolLockEpoch, 'version' | 'epoch' | 'tools'>): Buffer {
  return Buffer.from(
    canonicalJson({ domain: DOMAIN, version: lock.version, epoch: lock.epoch, tools: lock.tools }),
    'utf8'
  );
}

function toolHashes(tools: readonly WireToolMetadata[]): Record<string, string> {
  const hashes: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name)
      throw new TypeError('invalid_metadata');
    if (Object.hasOwn(hashes, tool.name)) throw new TypeError('duplicate_tool_name');
    hashes[tool.name] = sha256Hex(tool);
  }
  return hashes;
}

export function signToolLockEpoch(
  tools: readonly WireToolMetadata[],
  epoch: string,
  privateKey: SigningKey
): SignedToolLockEpoch {
  if (typeof epoch !== 'string' || !epoch.trim()) throw new TypeError('Expected non-empty epoch');
  const key = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey);
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')
    throw new TypeError('Expected Ed25519 private key');
  const lock = { version: 1 as const, epoch, tools: toolHashes(tools) };
  return { ...lock, signature: sign(null, payload(lock), key).toString('base64') };
}

function isEpoch(value: unknown): value is SignedToolLockEpoch {
  if (!value || typeof value !== 'object') return false;
  const lock = value as SignedToolLockEpoch;
  return (
    lock.version === 1 &&
    typeof lock.epoch === 'string' &&
    !!lock.epoch.trim() &&
    typeof lock.signature === 'string' &&
    !!lock.tools &&
    typeof lock.tools === 'object' &&
    !Array.isArray(lock.tools) &&
    Object.entries(lock.tools).every(
      ([name, hash]) => !!name && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
    )
  );
}

/** Caller supplies a pinned trust key. Epoch ordering/rollback policy belongs to the caller. */
export function verifyToolLockEpoch(lock: unknown, publicKey: SigningKey): ToolLockVerification {
  const invalid: ToolLockVerification = {
    ok: false,
    errors: [{ code: 'invalid_signature' }],
    warnings: [],
  };
  try {
    if (!isEpoch(lock)) return invalid;
    const key = publicKey instanceof KeyObject ? publicKey : createPublicKey(publicKey);
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') return invalid;
    const signature = Buffer.from(lock.signature, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== lock.signature) return invalid;
    return verify(null, payload(lock), key, signature)
      ? { ok: true, errors: [], warnings: [] }
      : invalid;
  } catch {
    return invalid;
  }
}

/** Known tools always fail closed on drift. Validly signed additions warn unless strict. */
export function verifyLiveToolsAgainstLock(
  tools: readonly WireToolMetadata[],
  lock: unknown,
  publicKey: SigningKey,
  options: { strict?: boolean } = {}
): ToolLockVerification {
  const result = verifyToolLockEpoch(lock, publicKey);
  if (!result.ok || !isEpoch(lock)) return result;
  const strict = options.strict ?? process.env.SN_STRICT_LOCK === '1';
  let live: Record<string, string>;
  try {
    live = toolHashes(tools);
  } catch (error) {
    return {
      ok: false,
      errors: [
        {
          code:
            error instanceof Error && error.message === 'duplicate_tool_name'
              ? 'duplicate_tool_name'
              : 'invalid_metadata',
        },
      ],
      warnings: [],
    };
  }
  for (const [name, hash] of Object.entries(live)) {
    if (!Object.hasOwn(lock.tools, name)) {
      (strict ? result.errors : result.warnings).push({ code: 'unknown_tool', tool: name });
    } else if (lock.tools[name] !== hash) {
      result.errors.push({ code: 'hash_mismatch', tool: name });
    }
  }
  for (const name of Object.keys(lock.tools)) {
    if (!Object.hasOwn(live, name))
      (strict ? result.errors : result.warnings).push({ code: 'missing_tool', tool: name });
  }
  result.ok = result.errors.length === 0;
  return result;
}
