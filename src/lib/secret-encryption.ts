/**
 * Envelope encryption for public.mcp_oauth_clients.client_secret (#2842).
 *
 * public.mcp_oauth_clients.client_secret cannot be hashed: the MCP SDK's
 * clientAuth.js compares the presented secret against the stored value
 * directly, and Social Neuron does not control that comparison. Envelope
 * encryption is the only available mitigation for the recoverable-plaintext
 * finding — this module is the ONLY reader/writer of the encryption key.
 *
 * Byte-compatible with the platform's 'v1:<base64 iv>:<base64 ciphertext+authTag>'
 * AES-256-GCM v1 envelope (96-bit IV, 128-bit tag appended to the ciphertext)
 * — deliberately the same envelope so tooling and mental model stay
 * consistent across the encrypted-secret surfaces in this repo, even though
 * this table has its own key.
 *
 * Keys come from env:
 *   MCP_CLIENT_SECRET_ENCRYPTION_KEY        — primary (32 bytes, base64)
 *   MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY — rotation fallback, decrypt-only
 *
 * decryptClientSecret NEVER throws — a thrown error here becomes a 500 on
 * the OAuth token endpoint, and a 500 tells MCP clients "retry", which
 * produces an endless retry storm instead of a clean re-authorization
 * (see the comment block in oauth-provider.ts around rejectTokenRequest).
 */
import crypto from 'node:crypto';

const ENC_PREFIX = 'v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV for GCM
const AUTH_TAG_LENGTH = 16; // 128-bit auth tag, appended to the ciphertext

const PRIMARY_KEY_ENV = 'MCP_CLIENT_SECRET_ENCRYPTION_KEY';
const LEGACY_KEY_ENV = 'MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY';

export interface EncryptedClientSecret {
  enc: string;
  keyId: string;
}

/** Read + validate a 32-byte base64 key from env. Never throws. */
function readKey(envVar: string): Buffer | null {
  const raw = process.env[envVar];
  if (!raw) return null;
  let key: Buffer;
  try {
    key = Buffer.from(raw, 'base64');
  } catch {
    return null;
  }
  if (key.length !== 32) return null;
  return key;
}

/** First 8 hex chars of sha256(key) — identifies which key encrypted a row without exposing it. */
function keyId(key: Buffer): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
}

/** Whether MCP_CLIENT_SECRET_ENCRYPTION_KEY is configured and well-formed. */
export function isSecretEncryptionEnabled(): boolean {
  return readKey(PRIMARY_KEY_ENV) !== null;
}

/**
 * Encrypt a client secret for storage in client_secret_enc.
 * Returns null when encryption is disabled (no/invalid primary key) or the
 * secret is empty (public clients have no secret to protect).
 */
export function encryptClientSecret(
  plain: string | null | undefined
): EncryptedClientSecret | null {
  if (!plain) return null;
  const key = readKey(PRIMARY_KEY_ENV);
  if (!key) return null;
  try {
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const combined = Buffer.concat([ciphertext, cipher.getAuthTag()]);
    return {
      enc: `${ENC_PREFIX}${iv.toString('base64')}:${combined.toString('base64')}`,
      keyId: keyId(key),
    };
  } catch {
    return null;
  }
}

/** Attempt decryption with one key; null on any failure (never throws). */
function tryDecryptWithKey(enc: string, key: Buffer): string | null {
  const parts = enc.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, ivBase64, ciphertextBase64] = parts;

  let iv: Buffer;
  let combined: Buffer;
  try {
    iv = Buffer.from(ivBase64, 'base64');
    combined = Buffer.from(ciphertextBase64, 'base64');
  } catch {
    return null;
  }
  if (iv.length !== IV_LENGTH || combined.length <= AUTH_TAG_LENGTH) return null;

  const ciphertext = combined.subarray(0, combined.length - AUTH_TAG_LENGTH);
  const authTag = combined.subarray(combined.length - AUTH_TAG_LENGTH);

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Decrypt a client_secret_enc value. Tries the primary key, then the legacy
 * key (rotation window). Returns null on ANY failure — malformed envelope,
 * missing key, wrong key — never throws.
 */
export function decryptClientSecret(enc: string | null | undefined): string | null {
  if (!enc) return null;

  const primary = readKey(PRIMARY_KEY_ENV);
  if (primary) {
    const result = tryDecryptWithKey(enc, primary);
    if (result !== null) return result;
  }

  const legacy = readKey(LEGACY_KEY_ENV);
  if (legacy) {
    const result = tryDecryptWithKey(enc, legacy);
    if (result !== null) return result;
  }

  return null;
}
