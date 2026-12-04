import { createHash } from 'node:crypto';

function quote(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError('Invalid lone surrogate');
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError('Invalid lone surrogate');
    }
  }
  return JSON.stringify(value);
}

/** RFC 8785 JCS for JSON data; undefined object members are omitted.
 * Non-JSON values (including sparse/undefined array entries) are rejected.
 * Object keys use UTF-16 ordering; strings are never Unicode-normalized.
 */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  function serialize(input: unknown): string {
    if (input === null) return 'null';
    if (typeof input === 'string') return quote(input);
    if (typeof input === 'boolean') return input ? 'true' : 'false';
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw new TypeError('Non-finite JSON number');
      return JSON.stringify(input);
    }
    if (typeof input !== 'object') throw new TypeError('Unsupported JSON value');
    if (ancestors.has(input)) throw new TypeError('Cannot serialize cyclic JSON');
    const prototype: unknown = Object.getPrototypeOf(input);
    if (!Array.isArray(input) && prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Expected a plain JSON object');
    }
    ancestors.add(input);
    try {
      if (Array.isArray(input)) return `[${Array.from(input, serialize).join(',')}]`;
      const record = input as Record<string, unknown>;
      const members: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const member = record[key];
        if (member !== undefined) members.push(`${quote(key)}:${serialize(member)}`);
      }
      return `{${members.join(',')}}`;
    } finally {
      ancestors.delete(input);
    }
  }
  return serialize(value);
}

export function sha256Hex(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
