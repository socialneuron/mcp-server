import { describe, expect, it } from 'vitest';
import { applyProjectFlag } from './call.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('sn call --project', () => {
  it('adds the named brand to the tool arguments', () => {
    expect(applyProjectFlag({ _: [], project: A }, { text: 'hi' })).toEqual({
      args: { text: 'hi', project_id: A },
    });
  });

  it('also accepts --project-id, like the other commands', () => {
    expect(applyProjectFlag({ _: [], 'project-id': A }, {})).toEqual({ args: { project_id: A } });
  });

  it('refuses --project and --project-id naming different brands', () => {
    expect(applyProjectFlag({ _: [], project: A, 'project-id': B }, {}).error).toMatch(/different/);
  });

  it('leaves the arguments alone without the flag', () => {
    expect(applyProjectFlag({ _: [] }, { text: 'hi' })).toEqual({ args: { text: 'hi' } });
  });

  it('accepts the same brand in both places', () => {
    expect(applyProjectFlag({ _: [], project: A }, { project_id: A })).toEqual({
      args: { project_id: A },
    });
  });

  it('refuses two different brands instead of choosing one', () => {
    expect(applyProjectFlag({ _: [], project: A }, { project_id: B }).error).toMatch(/different/);
  });

  it.each([['not-a-uuid'], [''], [true]])('refuses an invalid value: %j', value => {
    expect(applyProjectFlag({ _: [], project: value as string }, {}).error).toMatch(/UUID/);
  });
});
