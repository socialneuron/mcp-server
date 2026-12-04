import { describe, expect, it } from 'vitest';
import { recipePreviewFingerprint } from './recipe-preview.js';

const recipe = {
  id: 'recipe-one',
  slug: 'carousel',
  version: '1.0.0',
  project_id: null,
  steps: [
    { id: 'step-one', type: 'generate_content', config: { model: 'example', temperature: 0.4 } },
  ],
  inputs_schema: { type: 'object', properties: { topic: { type: 'string' } } },
  default_inputs: { platform: 'instagram' },
  requires_approval: true,
  approval_policy: null,
  graduation_config: {},
  max_retries: 3,
  pillar_slug: [],
  estimated_credits: 18,
  estimated_duration_seconds: 120,
};

describe('recipe execution preview fingerprints', () => {
  it('uses stable object ordering and preserves array ordering', () => {
    const original = recipePreviewFingerprint(recipe, 'project-one', {
      topic: 'Review',
      options: { a: 1, b: 2 },
    });
    const reordered = Object.fromEntries(Object.entries(recipe).reverse());
    expect(
      recipePreviewFingerprint(reordered, 'project-one', {
        options: { b: 2, a: 1 },
        topic: 'Review',
      })
    ).toBe(original);
    expect(original).toMatch(/^v1:[a-f0-9]{64}$/);
    expect(recipePreviewFingerprint(recipe, 'project-one', { order: [1, 2] })).not.toBe(
      recipePreviewFingerprint(recipe, 'project-one', { order: [2, 1] })
    );
  });

  it.each([
    { id: 'different-recipe' },
    { version: '1.0.1' },
    { project_id: 'project-one' },
    { approval_policy: { expiryHours: 2 } },
    { graduation_config: { enabled: true, minSamples: 10, minScore: 8 } },
    { max_retries: 9 },
    { pillar_slug: ['product-demo'] },
    { slug: 'different-slug' },
    { steps: [{ ...recipe.steps[0], config: { model: 'different-model', temperature: 0.4 } }] },
    { default_inputs: { platform: 'youtube' } },
    { requires_approval: false },
    { estimated_credits: 19 },
    { estimated_duration_seconds: 121 },
    { inputs_schema: [] },
  ])('changes when the definition changes: %j', patch => {
    expect(recipePreviewFingerprint({ ...recipe, ...patch }, 'project-one', {})).not.toBe(
      recipePreviewFingerprint(recipe, 'project-one', {})
    );
  });

  it('binds project and exact inputs without treating unrelated usage metrics as definition changes', () => {
    const original = recipePreviewFingerprint(recipe, 'project-one', { topic: 'One' });
    expect(recipePreviewFingerprint(recipe, 'project-two', { topic: 'One' })).not.toBe(original);
    expect(recipePreviewFingerprint(recipe, 'project-one', { topic: 'Two' })).not.toBe(original);
    expect(
      recipePreviewFingerprint({ ...recipe, success_rate: 42, run_count: 100 }, 'project-one', {
        topic: 'One',
      })
    ).toBe(original);
  });

  it.each([
    undefined,
    NaN,
    Infinity,
    BigInt(1),
    () => 'not-json',
    new Date(),
    new Map(),
    Symbol('not-json'),
  ])('rejects values JSON would omit or transform: %s', value => {
    expect(() => recipePreviewFingerprint(recipe, 'project-one', { value })).toThrow();
  });

  it('rejects cycles and sparse arrays but permits repeated noncyclic objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => recipePreviewFingerprint(recipe, 'project-one', cyclic)).toThrow();
    expect(() =>
      recipePreviewFingerprint(recipe, 'project-one', { sparse: new Array(1) })
    ).toThrow();
    const shared = { value: 1 };
    expect(() =>
      recipePreviewFingerprint(recipe, 'project-one', { one: shared, two: shared })
    ).not.toThrow();
  });

  it('rejects accessors and array properties that JSON transport cannot preserve', () => {
    const objectAccessor = Object.defineProperty({}, 'value', { enumerable: true, get: () => 1 });
    const arrayAccessor = Object.defineProperty([], 0, { enumerable: true, get: () => 1 });
    const extendedArray = Object.assign([1], { other: 2 });
    for (const value of [objectAccessor, arrayAccessor, extendedArray]) {
      expect(() => recipePreviewFingerprint(recipe, 'project-one', { value })).toThrow();
    }
  });

  it.each([
    { version: undefined },
    { version: 1 },
    { steps: [] },
    { estimated_credits: Infinity },
    { default_inputs: undefined },
    { requires_approval: undefined },
    { approval_policy: undefined },
    { graduation_config: [] },
    { max_retries: -1 },
    { pillar_slug: {} },
  ])('rejects an incomplete or malformed execution definition: %j', patch => {
    expect(() => recipePreviewFingerprint({ ...recipe, ...patch }, 'project-one', {})).toThrow();
  });

  it.each([
    'version',
    'project_id',
    'default_inputs',
    'requires_approval',
    'estimated_credits',
    'estimated_duration_seconds',
    'max_retries',
    'approval_policy',
    'graduation_config',
    'pillar_slug',
  ])('preserves schema-compatible null for %s but rejects an absent field', field => {
    const nullable = { ...recipe, [field]: null };
    expect(() => recipePreviewFingerprint(nullable, 'project-one', {})).not.toThrow();
    expect(() =>
      recipePreviewFingerprint({ ...recipe, [field]: undefined }, 'project-one', {})
    ).toThrow();
    if (recipe[field as keyof typeof recipe] !== null) {
      expect(recipePreviewFingerprint(nullable, 'project-one', {})).not.toBe(
        recipePreviewFingerprint(recipe, 'project-one', {})
      );
    }
  });
});
