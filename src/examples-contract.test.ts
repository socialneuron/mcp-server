import { readFileSync, readdirSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildDiscoveryCatalog } from "./lib/discovery-catalog.js";

/**
 * The published REST examples must call routes and arguments that the server accepts.
 * The only REST routes are GET /v1/tools, GET /v1/openapi.json and POST /v1/tools/{name}.
 */
const REST_DIR = "examples/rest/";
const REST_EXAMPLES = readdirSync(REST_DIR)
  .filter((name) => name.endsWith(".sh"))
  .map((name) => REST_DIR + name);

type Schema = { properties?: Record<string, unknown> };
const schemas = new Map<string, Schema>();

beforeAll(async () => {
  for (const tool of await buildDiscoveryCatalog("full")) {
    schemas.set(tool.name, tool.inputSchema as Schema);
  }
});

function expectValidCall(tool: string, body: string): void {
  const schema = schemas.get(tool);
  expect(schema, `unknown tool ${tool}`).toBeDefined();
  const args = JSON.parse(body) as Record<string, unknown>;
  const unknown = Object.keys(args).filter(
    (key) => !(key in (schema?.properties ?? {})),
  );
  expect(unknown, `${tool}: unknown arguments`).toEqual([]);
  const result = z
    .fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0])
    .safeParse(args);
  expect(result.error?.issues ?? [], `${tool}: invalid arguments`).toEqual([]);
}

describe("published REST examples", () => {
  it.each(REST_EXAMPLES)("%s calls only routes that exist", (file) => {
    const text = readFileSync(file, "utf8");
    const paths = [...text.matchAll(/\$BASE(\/[^"\s]*)/g)].map(
      (match) => match[1],
    );
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths)
      expect(path).toMatch(/^\/tools(\/\$1|\?[a-z]+=[a-z]+)?$/);
  });

  it.each(REST_EXAMPLES)(
    "%s calls known tools with arguments they accept",
    (file) => {
      const text = readFileSync(file, "utf8");
      const calls = [...text.matchAll(/call_tool ([a-z_]+)(?: '([^']*)')?/g)];
      expect(calls.length).toBeGreaterThan(0);
      for (const [, tool, body] of calls) {
        expect(schemas.has(tool), `unknown tool ${tool}`).toBe(true);
        if (body) expectValidCall(tool, body);
      }
    },
  );

  // Once a plan has approval rows, schedule_content_plan fails until one is approved,
  // and dry_run does not skip that check.
  it.each([
    [
      "examples/rest/05-content-plan.sh",
      "call_tool schedule_content_plan",
      "call_tool submit_",
    ],
    [
      "examples/sdk/02-content-plan-workflow.ts",
      "await sn.plans.schedule(",
      "submitForApproval(",
    ],
  ])(
    "%s previews the schedule before asking for approval",
    (file, preview, submit) => {
      const text = readFileSync(file, "utf8");
      expect(text.indexOf(preview)).toBeGreaterThan(-1);
      expect(text.indexOf(submit)).toBeGreaterThan(text.indexOf(preview));
    },
  );

  it("docs/rest-api.md shows tool calls with arguments they accept", () => {
    const text = readFileSync("docs/rest-api.md", "utf8");
    const calls = [
      ...text.matchAll(/-d '([^']*)' \\\n\s+https:\S+\/v1\/tools\/([a-z_]+)/g),
    ];
    expect(calls.length).toBeGreaterThan(0);
    for (const [, body, tool] of calls) expectValidCall(tool, body);
  });
});
