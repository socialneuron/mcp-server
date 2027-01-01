import { TOOL_CATALOG } from './tool-catalog.js';

/**
 * Tools that return stored plans or performance summaries. Those records also
 * hold a suggested video model and prompt text written for the generators, which
 * this surface does not have.
 */
const PLAN_TOOLS = new Set([
  'get_ideation_context',
  'plan_content_week',
  'get_content_plan',
  'save_content_plan',
  'update_content_plan',
]);
const GENERATOR_FIELDS = new Set([
  'recommendedModel',
  'recommended_model',
  'recommendedDuration',
  'promptInjection',
]);

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

let toolNames: string[] | undefined;

/** Recovery hints may name only tools that this surface has. */
function namesHiddenTool(hint: unknown, visible: (name: string) => boolean): boolean {
  toolNames ??= TOOL_CATALOG.map(tool => tool.name).filter(name => name.includes('_'));
  return (
    typeof hint === 'string' &&
    toolNames.some(name => !visible(name) && new RegExp(`\\b${name}\\b`).test(hint))
  );
}

function tidy(value: unknown, dropFields: boolean, visible: (name: string) => boolean): unknown {
  if (Array.isArray(value)) return value.map(item => tidy(item, dropFields, visible));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (dropFields && GENERATOR_FIELDS.has(key)) continue;
    out[key] =
      key === 'recover_with' && Array.isArray(item)
        ? item.filter(hint => !namesHiddenTool(hint, visible))
        : tidy(item, dropFields, visible);
  }
  return out;
}

/**
 * Take out of a structured result what only makes sense beside the generators.
 * Plain text is never rewritten here, because it can hold the user's own words.
 */
export function tidyDirectoryResult(
  tool: string,
  result: unknown,
  visible: (name: string) => boolean
): unknown {
  if (!result || typeof result !== 'object') return result;
  const { content, structuredContent, ...rest } = result as ToolResult;
  const dropFields = PLAN_TOOLS.has(tool);
  const clean = (value: unknown) => tidy(value, dropFields, visible);
  return {
    ...rest,
    ...(content ? { content: content.map(block => tidyBlock(block, clean)) } : {}),
    ...(structuredContent === undefined ? {} : { structuredContent: clean(structuredContent) }),
  };
}

function tidyBlock(
  block: { type: string; text?: string },
  clean: (value: unknown) => unknown
): { type: string; text?: string } {
  if (block.type !== 'text' || !block.text?.startsWith('{')) return block;
  try {
    return { ...block, text: JSON.stringify(clean(JSON.parse(block.text)), null, 2) };
  } catch {
    return block;
  }
}
