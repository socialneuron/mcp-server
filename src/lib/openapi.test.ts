import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildOpenApiDocument,
  publicRestToolCount,
  __resetOpenApiCache,
  normalizeOpenApiServerUrl,
} from './openapi.js';
import { TOOL_CATALOG } from './tool-catalog.js';
import { HIDDEN_FAILING_TOOLS } from './tool-profile.js';
import { TOOL_SCOPES } from '../auth/scopes.js';

describe('buildOpenApiDocument', () => {
  beforeEach(() => __resetOpenApiCache());

  it('describes permission denials without claiming a paid upgrade is required', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    const description = doc.components.securitySchemes.bearerAuth.description;
    expect(description).toContain('granted scopes');
    expect(description).not.toMatch(/upgrade|upsell/i);
  });

  it('is a valid OpenAPI 3.1 document with the right frame', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info.title).toBe('Social Neuron REST API');
    expect(doc.servers[0].url).toMatch(/\/v1$/);
    expect(doc.components.securitySchemes.bearerAuth.scheme).toBe('bearer');
    expect(doc.components.securitySchemes.oauth2.flows.authorizationCode.scopes).toMatchObject({
      'mcp:read': expect.any(String),
      'mcp:write': expect.any(String),
      'mcp:distribute': expect.any(String),
      'mcp:analytics': expect.any(String),
      'mcp:comments': expect.any(String),
      'mcp:autopilot': expect.any(String),
    });
  });

  it('derives REST /v1 from the MCP endpoint env value used in production', () => {
    expect(normalizeOpenApiServerUrl('https://mcp.socialneuron.com/mcp')).toBe(
      'https://mcp.socialneuron.com/v1'
    );
    expect(normalizeOpenApiServerUrl('https://mcp.socialneuron.com/mcp/')).toBe(
      'https://mcp.socialneuron.com/v1'
    );
    expect(normalizeOpenApiServerUrl('https://mcp.socialneuron.com')).toBe(
      'https://mcp.socialneuron.com/v1'
    );
  });

  it('emits exactly one POST /tools/{name} per public tool', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    const pathKeys = Object.keys(doc.paths);
    expect(pathKeys.length).toBe(publicRestToolCount());
    // Public surface = catalog minus localOnly, internal, and hidden-count tools.
    const expected = TOOL_CATALOG.filter(
      t =>
        !t.localOnly && !t.internal && !t.hiddenFromPublicCount && !HIDDEN_FAILING_TOOLS.has(t.name)
    ).length;
    expect(pathKeys.length).toBe(expected);
    for (const k of pathKeys) {
      expect(k).toMatch(/^\/tools\//);
      expect(doc.paths[k].post.operationId).toBe(k.replace('/tools/', ''));
      expect(doc.paths[k].post.description).toEqual(expect.any(String));
      expect(doc.paths[k].post.responses['401'].content['application/json'].schema.$ref).toBe(
        '#/components/schemas/AuthError'
      );
    }
  });

  it('never exposes internal, localOnly, or hidden-count tools', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    const internal = TOOL_CATALOG.filter(t => t.internal).map(t => t.name);
    const local = TOOL_CATALOG.filter(t => t.localOnly).map(t => t.name);
    const hidden = TOOL_CATALOG.filter(t => t.hiddenFromPublicCount).map(t => t.name);
    for (const n of [...internal, ...local, ...hidden]) {
      expect(doc.paths[`/tools/${n}`]).toBeUndefined();
    }
  });

  it('carries the required scope on each operation', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    const sample = TOOL_CATALOG.find(t => !t.localOnly && !t.internal && TOOL_SCOPES[t.name])!;
    const op = doc.paths[`/tools/${sample.name}`].post;
    expect(op['x-required-scope']).toBe(TOOL_SCOPES[sample.name]);
    expect(op.security).toEqual([{ bearerAuth: [] }, { oauth2: [TOOL_SCOPES[sample.name]] }]);
  });

  it('defines the ToolError schema with the #188 taxonomy', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    const codes = doc.components.schemas.ToolError.properties.error.properties.error_type.enum;
    expect(codes).toEqual(
      expect.arrayContaining([
        'policy_block',
        'validation_error',
        'permission_denied',
        'billing_error',
        'rate_limited',
        'not_found',
        'upstream_error',
        'server_error',
      ])
    );
    // Error responses reference it.
    const anyOp = Object.values(doc.paths)[0] as any;
    expect(anyOp.post.responses['403'].content['application/json'].schema.$ref).toBe(
      '#/components/schemas/ToolError'
    );
  });

  it('uses the real input schema as the request body when the tool has params', async () => {
    const doc = (await buildOpenApiDocument()) as any;
    // schedule_post is a known multi-arg tool.
    const op = doc.paths['/tools/schedule_post']?.post;
    if (op) {
      const schema = op.requestBody.content['application/json'].schema;
      expect(schema.type).toBe('object');
      expect(Object.keys(schema.properties ?? {}).length).toBeGreaterThan(0);
    }
  });
});

it('isolates OpenAI and full OpenAPI caches and omits broad recipe operations', async () => {
  const full = await buildOpenApiDocument();
  const review = await buildOpenApiDocument('openai-review');
  const paths = review.paths as Record<string, unknown>;
  expect(paths['/tools/preview_skill']).toBeDefined();
  for (const name of [
    'list_recipes',
    'get_recipe_details',
    'execute_recipe',
    'get_recipe_run_status',
    'run_skill',
  ])
    expect(paths[`/tools/${name}`]).toBeUndefined();
  expect((full.paths as Record<string, unknown>)['/tools/execute_recipe']).toBeDefined();
  expect(await buildOpenApiDocument()).toBe(full);
  expect(await buildOpenApiDocument('openai-review')).toBe(review);
});
