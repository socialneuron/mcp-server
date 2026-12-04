import { createHash } from 'node:crypto';

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

/** Stable JSON only: do not silently discard undefined, non-finite values or class instances. */
function canonicalJson(value: unknown, ancestors = new Set<object>(), depth = 0): string {
  if (depth > 100) throw new Error('Recipe preview data is too deeply nested.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || value === null || ancestors.has(value)) {
    throw new Error('Recipe preview requires finite, acyclic JSON data.');
  }
  if (!Array.isArray(value) && !isRecord(value)) {
    throw new Error('Recipe preview requires plain JSON objects.');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error('Recipe preview cannot contain symbol properties.');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index))
          throw new Error('Recipe preview cannot contain sparse arrays.');
        const descriptor = Object.getOwnPropertyDescriptor(value, index)!;
        if (!('value' in descriptor)) throw new Error('Recipe preview cannot contain accessors.');
        items.push(canonicalJson(descriptor.value, ancestors, depth + 1));
      }
      if (Object.keys(value).length !== value.length) {
        throw new Error('Recipe preview arrays cannot contain extra properties.');
      }
      return `[${items.join(',')}]`;
    }
    return `{${Object.keys(value)
      .sort()
      .map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
        if (!('value' in descriptor)) throw new Error('Recipe preview cannot contain accessors.');
        return `${JSON.stringify(key)}:${canonicalJson(descriptor.value, ancestors, depth + 1)}`;
      })
      .join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Binds a preview to this operation. This is not an authorization token, proof
 * of user review, replay protection, or an atomic database version check.
 */
export function recipePreviewFingerprint(
  recipe: unknown,
  projectId: string,
  inputs: unknown
): string {
  // Live information_schema verified 2026-09-07: version is nullable text;
  // estimates, defaults, approval flag/policy, retries and pillars permit SQL
  // null. Keep explicit null in the hash; absent fields remain invalid.
  if (
    !isRecord(recipe) ||
    typeof recipe.id !== 'string' ||
    !recipe.id.trim() ||
    typeof recipe.slug !== 'string' ||
    !recipe.slug.trim() ||
    !(recipe.version === null || typeof recipe.version === 'string') ||
    !(recipe.project_id === null || typeof recipe.project_id === 'string') ||
    !Array.isArray(recipe.steps) ||
    recipe.steps.length === 0 ||
    !(recipe.requires_approval === null || typeof recipe.requires_approval === 'boolean') ||
    !(recipe.approval_policy === null || isRecord(recipe.approval_policy)) ||
    !(recipe.graduation_config === null || isRecord(recipe.graduation_config)) ||
    !(
      recipe.max_retries === null ||
      (typeof recipe.max_retries === 'number' &&
        Number.isSafeInteger(recipe.max_retries) &&
        recipe.max_retries >= 0)
    ) ||
    !(
      recipe.pillar_slug === null ||
      (Array.isArray(recipe.pillar_slug) &&
        recipe.pillar_slug.every(value => typeof value === 'string'))
    ) ||
    !(
      recipe.estimated_credits === null ||
      (typeof recipe.estimated_credits === 'number' &&
        Number.isFinite(recipe.estimated_credits) &&
        recipe.estimated_credits >= 0)
    ) ||
    !(
      recipe.estimated_duration_seconds === null ||
      (typeof recipe.estimated_duration_seconds === 'number' &&
        Number.isFinite(recipe.estimated_duration_seconds) &&
        recipe.estimated_duration_seconds >= 0)
    ) ||
    !(recipe.default_inputs === null || isRecord(recipe.default_inputs)) ||
    !isRecord(inputs)
  ) {
    throw new Error('Recipe definition or inputs are incomplete or invalid for a preview.');
  }

  const definition = {
    id: recipe.id,
    slug: recipe.slug,
    version: recipe.version,
    project_id: recipe.project_id,
    steps: recipe.steps,
    inputs_schema: recipe.inputs_schema,
    default_inputs: recipe.default_inputs,
    requires_approval: recipe.requires_approval,
    approval_policy: recipe.approval_policy,
    graduation_config: recipe.graduation_config,
    max_retries: recipe.max_retries,
    pillar_slug: recipe.pillar_slug,
    estimated_credits: recipe.estimated_credits,
    estimated_duration_seconds: recipe.estimated_duration_seconds,
  };
  return `v1:${createHash('sha256')
    .update(
      canonicalJson({
        contract: 'recipe-execution-preview-v1',
        definition,
        project_id: projectId,
        inputs,
      })
    )
    .digest('hex')}`;
}
