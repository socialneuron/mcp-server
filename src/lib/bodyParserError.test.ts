import { describe, expect, it } from 'vitest';
import { classifyBodyParserError } from './bodyParserError.js';

describe('classifyBodyParserError (#3385)', () => {
  it('entity.too.large / 413 → payload_too_large (pre-existing contract preserved)', () => {
    expect(
      classifyBodyParserError(Object.assign(new Error('too big'), { type: 'entity.too.large' }))
        ?.status
    ).toBe(413);
    expect(
      classifyBodyParserError(Object.assign(new Error('too big'), { status: 413 }))?.status
    ).toBe(413);
  });

  it('entity.parse.failed → 400 invalid_json, no capture path', () => {
    const r = classifyBodyParserError(
      Object.assign(new Error('Unexpected token < in JSON'), {
        type: 'entity.parse.failed',
        status: 400,
      })
    );
    expect(r).toEqual({
      status: 400,
      body: { error: 'invalid_json', error_description: 'Request body is not valid JSON.' },
    });
  });

  it('anything else → null (stays on the captureException path)', () => {
    expect(classifyBodyParserError(new Error('boom'))).toBeNull();
    expect(classifyBodyParserError(Object.assign(new Error('nope'), { status: 400 }))).toBeNull();
    expect(
      classifyBodyParserError(
        Object.assign(new Error('415'), { type: 'charset.unsupported', status: 415 })
      )
    ).toBeNull();
  });
});
