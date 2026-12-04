import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  signToolLockEpoch,
  verifyToolLockEpoch,
  verifyLiveToolsAgainstLock,
} from './tools-lock-verify.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const tool = {
  name: 'example',
  description: 'Safe description',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
};
const lock = () => signToolLockEpoch([tool], 'epoch-1', privateKey);

describe('signed tool lock epochs', () => {
  it('signs and verifies a canonical epoch deterministically', () => {
    expect(lock()).toEqual(lock());
    expect(verifyToolLockEpoch(lock(), publicKey).ok).toBe(true);
    expect(verifyLiveToolsAgainstLock([tool], lock(), publicKey)).toEqual({
      ok: true,
      errors: [],
      warnings: [],
    });
  });
  it('accepts PEM keys', () => {
    const signed = signToolLockEpoch(
      [tool],
      'epoch-1',
      privateKey.export({ type: 'pkcs8', format: 'pem' })
    );
    expect(verifyToolLockEpoch(signed, publicKey.export({ type: 'spki', format: 'pem' })).ok).toBe(
      true
    );
  });
  it('rejects a different trusted key and modified epoch', () => {
    expect(verifyToolLockEpoch(lock(), generateKeyPairSync('ed25519').publicKey).ok).toBe(false);
    expect(verifyToolLockEpoch({ ...lock(), epoch: 'epoch-2' }, publicKey).ok).toBe(false);
  });
  it('rejects tampered hashes and malformed signatures', () => {
    const signed = lock();
    signed.tools.example = '0'.repeat(64);
    expect(verifyToolLockEpoch(signed, publicKey).ok).toBe(false);
    expect(verifyToolLockEpoch({ ...lock(), signature: 'garbage' }, publicKey).ok).toBe(false);
  });
  it('fails closed on invalid signatures before comparing metadata', () => {
    expect(
      verifyLiveToolsAgainstLock([], { ...lock(), signature: '' }, publicKey).errors[0].code
    ).toBe('invalid_signature');
  });
  it('rejects duplicate names in signing and live discovery', () => {
    expect(() => signToolLockEpoch([tool, tool], 'epoch-1', privateKey)).toThrow(
      'duplicate_tool_name'
    );
    expect(verifyLiveToolsAgainstLock([tool, tool], lock(), publicKey).errors[0].code).toBe(
      'duplicate_tool_name'
    );
  });
  it.each(['description', 'inputSchema', 'annotations', '_meta', 'outputSchema', 'title'])(
    'seals wire field %s',
    field => {
      const changed = { ...tool, [field]: { changed: true } };
      expect(verifyLiveToolsAgainstLock([changed], lock(), publicKey).errors[0].code).toBe(
        'hash_mismatch'
      );
    }
  );
  it('allows object field reordering', () => {
    const reordered = {
      annotations: tool.annotations,
      inputSchema: tool.inputSchema,
      description: tool.description,
      name: tool.name,
    };
    expect(verifyLiveToolsAgainstLock([reordered], lock(), publicKey).ok).toBe(true);
  });
  it('warns for added and missing tools by default', () => {
    const result = verifyLiveToolsAgainstLock([{ ...tool, name: 'new' }], lock(), publicKey, {
      strict: false,
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.map(issue => issue.code)).toEqual(['unknown_tool', 'missing_tool']);
  });
  it('fails closed for additions and omissions in strict mode', () => {
    const result = verifyLiveToolsAgainstLock([{ ...tool, name: 'new' }], lock(), publicKey, {
      strict: true,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.map(issue => issue.code)).toEqual(['unknown_tool', 'missing_tool']);
  });
  it('reads the strict environment default', () => {
    const previous = process.env.SN_STRICT_LOCK;
    process.env.SN_STRICT_LOCK = '1';
    try {
      expect(verifyLiveToolsAgainstLock([], lock(), publicKey).ok).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SN_STRICT_LOCK;
      else process.env.SN_STRICT_LOCK = previous;
    }
  });
  it('rejects non-Ed25519 keys', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    expect(() => signToolLockEpoch([tool], 'epoch-1', ec.privateKey)).toThrow(/Ed25519/);
    expect(verifyToolLockEpoch(lock(), ec.publicKey).ok).toBe(false);
  });
  it('handles prototype-like tool names as ordinary names', () => {
    const tools = [{ ...tool, name: '__proto__' }];
    expect(
      verifyLiveToolsAgainstLock(tools, signToolLockEpoch(tools, 'epoch-1', privateKey), publicKey)
        .ok
    ).toBe(true);
  });
  it.each([null, {}, { version: 2 }, { version: 1, tools: [] }])(
    'fails closed on malformed epochs %#',
    epoch => {
      expect(verifyToolLockEpoch(epoch, publicKey).ok).toBe(false);
    }
  );
});
