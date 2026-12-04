import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import {
  isSecretEncryptionEnabled,
  encryptClientSecret,
  decryptClientSecret,
} from './secret-encryption.js';

// Deterministic 32-byte (256-bit) test keys, base64-encoded — same shape
// the platform's OAUTH_ENCRYPTION_KEY uses (byte-compatible v1 envelope).
const PRIMARY_KEY = Buffer.alloc(32, 7).toString('base64');
const LEGACY_KEY = Buffer.alloc(32, 9).toString('base64');

const PRIMARY_ENV = 'MCP_CLIENT_SECRET_ENCRYPTION_KEY';
const LEGACY_ENV = 'MCP_CLIENT_SECRET_ENCRYPTION_KEY_LEGACY';

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const originals: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    originals[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(originals)) {
      if (originals[key] === undefined) delete process.env[key];
      else process.env[key] = originals[key];
    }
  }
}

describe('secret-encryption', () => {
  const originalPrimary = process.env[PRIMARY_ENV];
  const originalLegacy = process.env[LEGACY_ENV];

  beforeEach(() => {
    delete process.env[PRIMARY_ENV];
    delete process.env[LEGACY_ENV];
  });

  afterEach(() => {
    if (originalPrimary === undefined) delete process.env[PRIMARY_ENV];
    else process.env[PRIMARY_ENV] = originalPrimary;
    if (originalLegacy === undefined) delete process.env[LEGACY_ENV];
    else process.env[LEGACY_ENV] = originalLegacy;
  });

  describe('isSecretEncryptionEnabled', () => {
    it('is false when no key is configured', () => {
      expect(isSecretEncryptionEnabled()).toBe(false);
    });

    it('is true when a well-formed primary key is configured', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        expect(isSecretEncryptionEnabled()).toBe(true);
      });
    });

    it('is false when the primary key is not 32 bytes', () => {
      withEnv({ [PRIMARY_ENV]: Buffer.alloc(16, 1).toString('base64') }, () => {
        expect(isSecretEncryptionEnabled()).toBe(false);
      });
    });
  });

  describe('encryptClientSecret / decryptClientSecret round trip', () => {
    it('round-trips a plaintext secret through the v1: envelope format', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        const result = encryptClientSecret('super-secret-value');
        expect(result).not.toBeNull();
        expect(result!.enc).toMatch(/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
        expect(result!.keyId).toBe(
          crypto
            .createHash('sha256')
            .update(Buffer.from(PRIMARY_KEY, 'base64'))
            .digest('hex')
            .slice(0, 8)
        );

        const decrypted = decryptClientSecret(result!.enc);
        expect(decrypted).toBe('super-secret-value');
      });
    });

    it('produces a distinct ciphertext on every call (random IV)', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        const a = encryptClientSecret('same-value');
        const b = encryptClientSecret('same-value');
        expect(a!.enc).not.toBe(b!.enc);
      });
    });
  });

  describe('encryptClientSecret edge cases', () => {
    it('returns null for an empty string', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        expect(encryptClientSecret('')).toBeNull();
      });
    });

    it('returns null when no key is configured', () => {
      expect(encryptClientSecret('some-secret')).toBeNull();
    });

    it('returns null for null/undefined input', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        expect(encryptClientSecret(null)).toBeNull();
        expect(encryptClientSecret(undefined)).toBeNull();
      });
    });
  });

  describe('decryptClientSecret legacy-key rotation fallback', () => {
    it('decrypts a value encrypted under the legacy key once it has rotated out of primary', () => {
      // Encrypt while LEGACY_KEY is still primary...
      let encryptedUnderOldPrimary: string;
      withEnv({ [PRIMARY_ENV]: LEGACY_KEY }, () => {
        const result = encryptClientSecret('rotated-secret');
        expect(result).not.toBeNull();
        encryptedUnderOldPrimary = result!.enc;
      });

      // ...then simulate the rotation window: new primary + old key as legacy fallback.
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY, [LEGACY_ENV]: LEGACY_KEY }, () => {
        expect(decryptClientSecret(encryptedUnderOldPrimary)).toBe('rotated-secret');
      });
    });

    it('returns null when neither primary nor legacy key can decrypt', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY, [LEGACY_ENV]: LEGACY_KEY }, () => {
        const wrongKeyEnc = (() => {
          const otherKey = Buffer.alloc(32, 42);
          const iv = crypto.randomBytes(12);
          const cipher = crypto.createCipheriv('aes-256-gcm', otherKey, iv, { authTagLength: 16 });
          const ciphertext = Buffer.concat([cipher.update('nope', 'utf8'), cipher.final()]);
          const combined = Buffer.concat([ciphertext, cipher.getAuthTag()]);
          return `v1:${iv.toString('base64')}:${combined.toString('base64')}`;
        })();
        expect(decryptClientSecret(wrongKeyEnc)).toBeNull();
      });
    });
  });

  describe('decryptClientSecret failure modes', () => {
    it('returns null (never throws) for a malformed envelope', () => {
      withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        expect(decryptClientSecret('not-an-envelope')).toBeNull();
        expect(decryptClientSecret('v1:only-two-parts')).toBeNull();
        expect(decryptClientSecret('v1:not-base64!!:also-not-base64!!')).toBeNull();
        expect(decryptClientSecret('')).toBeNull();
        expect(decryptClientSecret(null)).toBeNull();
        expect(decryptClientSecret(undefined)).toBeNull();
      });
    });

    it('returns null when no key is configured at all', () => {
      const enc = withEnv({ [PRIMARY_ENV]: PRIMARY_KEY }, () => {
        return encryptClientSecret('anything')!.enc;
      });
      // Keys cleared again by the outer beforeEach/withEnv restore.
      expect(decryptClientSecret(enc)).toBeNull();
    });
  });
});
