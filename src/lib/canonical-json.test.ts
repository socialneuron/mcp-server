import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from './canonical-json.js';

describe('RFC 8785 canonical JSON', () => {
  it('sorts nested object keys while preserving array order', () => {
    expect(canonicalJson({ z: [3, { b: true, a: null }], a: 'x' })).toBe(
      '{"a":"x","z":[3,{"a":null,"b":true}]}'
    );
  });
  it('uses ECMAScript number serialization and normalizes negative zero', () => {
    expect(canonicalJson([333333333.33333329, 1e30, 4.5, 2e-3, 1e-27, -0])).toBe(
      '[333333333.3333333,1e+30,4.5,0.002,1e-27,0]'
    );
  });
  it('sorts by UTF-16 code units without normalizing Unicode', () => {
    expect(canonicalJson({ '\uE000': 1, '😀': 2, '\r': 3, '€': 4 })).toBe(
      '{"\\r":3,"€":4,"😀":2,"":1}'
    );
    expect(canonicalJson('é')).not.toBe(canonicalJson('e\u0301'));
  });
  it('escapes strings using JSON escaping', () => {
    const value = '\u0000\b\t\n\f\r"\\';
    expect(canonicalJson(value)).toBe(JSON.stringify(value));
  });
  it('omits undefined object fields', () => {
    expect(canonicalJson({ a: undefined, b: false })).toBe('{"b":false}');
  });
  it.each([
    NaN,
    Infinity,
    -Infinity,
    undefined,
    BigInt(1),
    () => 1,
    Symbol('x'),
    new Date(),
    new Map(),
    [undefined],
    Array(1),
  ])('rejects non-JSON input %#', value => {
    expect(() => canonicalJson(value)).toThrow();
  });
  it.each(['\ud800', '\udfff', { '\ud800': 1 }])('rejects lone surrogates %#', value => {
    expect(() => canonicalJson(value)).toThrow(/surrogate/);
  });
  it('rejects cycles but accepts shared values', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalJson(cycle)).toThrow(/cyclic/);
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });
  it('hashes canonical UTF-8 bytes', () => {
    expect(sha256Hex(null)).toBe(
      ['74234e98afe7498fb5daf1f36ac2d78a', 'cc339464f950703b8c019892f982b90b'].join('')
    );
    expect(sha256Hex({ a: 1, b: 2 })).toBe(sha256Hex({ b: 2, a: 1 }));
  });
});
