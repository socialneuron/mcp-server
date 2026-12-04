import { describe, expect, it } from 'vitest';
import { buildAgentError } from './agent-error.js';

describe('buildAgentError', () => {
  it('returns a stable code, message, and actionable recovery hints', () => {
    expect(
      buildAgentError(
        'endpoint_not_found',
        'No route matches this request.',
        ['Inspect the OpenAPI document.'],
        { method: 'GET' }
      )
    ).toEqual({
      error: 'endpoint_not_found',
      error_code: 'endpoint_not_found',
      message: 'No route matches this request.',
      recover_with: ['Inspect the OpenAPI document.'],
      method: 'GET',
    });
  });
});
