/**
 * Shared tool registration module.
 * Used by both stdio (index.ts) and HTTP (http.ts) entry points.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ListToolsResult,
} from '@modelcontextprotocol/sdk/types.js';
import { TOOL_SCOPES, hasScope, SCOPE_EXEMPT_TOOLS } from '../auth/scopes.js';
import { applyAnnotations } from './tool-annotations.js';
import { applyOutputSchemas } from './tool-output-schemas.js';
import {
  logMcpToolInvocation,
  getVerifiedMediaCaller,
  refreshStdioScopesIfStale,
} from './supabase.js';
import { buildWwwAuthenticateHeader } from './www-authenticate.js';
import { toolError, classifyToolError } from './tool-error.js';
import {
  deriveErrorClassAndOrigin,
  getToolFailureDiagnostic,
  runWithToolTelemetry,
} from './telemetry-context.js';
import {
  applyToolProfile,
  isToolAllowedByProfile,
  toolDispatchError,
  type ToolProfile,
} from './tool-profile.js';
// Scanner middleware (Task 1.14). Imports from the in-package mirror of the
// repo-root TS SSOT (`lib/agent-harness/`). Mirror exists because mcp-server
// has its own tsconfig (`rootDir: ./src`, `moduleResolution: node16`) that
// rejects out-of-rootDir imports. See `src/lib/agent-harness/README.md`.
import { scanStructuredText } from './agent-harness/scanner.js';
import { CONSTANTS } from './agent-harness/constants.js';
import { getVerifiedMediaReferences } from './verified-media-reference.js';
import { registerMediaPreviewApp } from '../apps/media-preview.js';
import { applyStudioVisibility } from '../apps/ui-metadata.js';
import { studioViewsEnabled } from '../apps/studio.js';

import { registerAccountStatusTools } from '../tools/account-status.js';
import { registerIdeationTools } from '../tools/ideation.js';
import { registerContentTools } from '../tools/content.js';
import { registerMusicTools } from '../tools/music.js';
import { registerDistributionTools } from '../tools/distribution.js';
import { registerMediaTools } from '../tools/media.js';
import { registerAnalyticsTools } from '../tools/analytics.js';
import { registerBrandTools } from '../tools/brand.js';
import { registerScreenshotTools } from '../tools/screenshot.js';
import { registerRemotionTools } from '../tools/remotion.js';
import { registerInsightsTools } from '../tools/insights.js';
import { registerYouTubeAnalyticsTools } from '../tools/youtube-analytics.js';
import { registerCommentsTools } from '../tools/comments.js';
import { registerIdeationContextTools } from '../tools/ideation-context.js';
import { registerCreditsTools } from '../tools/credits.js';
import { registerGenerationOptionsTools } from '../tools/generation-options.js';
import { registerLoopSummaryTools } from '../tools/loop-summary.js';
import { registerUsageTools } from '../tools/usage.js';
import { registerAutopilotTools } from '../tools/autopilot.js';
import { registerRecipeTools } from '../tools/recipes.js';
import { registerExtractionTools } from '../tools/extraction.js';
import { registerQualityTools } from '../tools/quality.js';
import { registerVisualQualityTools } from '../tools/visualQuality.js';
import { registerPlanningTools } from '../tools/planning.js';
import { registerPlanApprovalTools } from '../tools/plan-approvals.js';
import { registerDiscoveryTools } from '../tools/discovery.js';
import { registerPipelineTools } from '../tools/pipeline.js';
import { registerSuggestTools } from '../tools/suggest.js';
import { registerDigestTools } from '../tools/digest.js';
import { registerBrandRuntimeTools } from '../tools/brandRuntime.js';
import { registerCarouselTools } from '../tools/carousel.js';
import { registerNicheResearchTools } from '../tools/niche-research.js';
import { registerHyperframesTools } from '../tools/hyperframes.js';
import { registerContentCalendarApp } from '../apps/content-calendar.js';
import { registerAnalyticsPulseApp } from '../apps/analytics-pulse.js';
import { registerConnectionTools } from '../tools/connections.js';
import { registerUploadSessionTools } from '../tools/uploadSessions.js';
import { registerUploadSessionApp } from '../apps/upload-session.js';
import { registerSkillsTools } from '../tools/skills.js';
import { registerLifecycleTools } from '../tools/lifecycle.js';

/**
 * Tool handler type. Matches the MCP SDK signature loosely — handlers are
 * called with positional args (typically `(args, extra)` for `server.tool`).
 * Kept permissive so the wrapper composes cleanly with handlers that take
 * a single arg, no args, or the full SDK ctx.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolHandler = (...args: any[]) => Promise<any>;

// Large uploads are validated by upload_media itself (10 MB ceiling). Scanning
// their encoded bytes as prose adds no prompt-injection coverage and would make
// the harness's 10 KB text limit reject every useful file. Replace only strict
// base64 values under the two supported upload keys in the scanner copy; the
// handler always receives the original arguments and every neighbouring field
// remains fully scanned.
const BASE64_PAYLOAD_KEYS = new Set(['file_data', 'fileData']);
const DATA_URI_PREFIX = /^data:[\w.+-]+\/[\w.+-]+;base64,/;
const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function redactBase64Payloads(args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  let changed = false;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const key of BASE64_PAYLOAD_KEYS) {
    const value = out[key];
    if (typeof value !== 'string' || value.length < 64) continue;
    const body = value.replace(DATA_URI_PREFIX, '');
    if (STRICT_BASE64.test(body)) {
      out[key] = `[base64:${body.length} chars omitted from prose scan]`;
      changed = true;
    }
  }
  return changed ? out : args;
}

function withheldOutput(code: 'policy_block' | 'server_error', message: string) {
  return toolError(code, message, {
    details: { retryable: false, action_may_have_completed: true },
    recover_with: [
      'Do not retry automatically. Check the existing action state or contact support.',
    ],
  });
}

/**
 * Per-tool input-length allowance.
 *
 * The scanner's `MAX_LENGTH` (10,000 chars) is a prompt-injection / regex-DoS
 * bound applied to the SERIALISED argument object, so it is deliberately not
 * raised globally. A tool whose own schema legitimately accepts more than that
 * gets a named, bounded allowance here instead.
 *
 * `generate_video.prompt` is capped at 30,000 by its zod schema (the provider
 * cap for timed multi-shot seedance-2.5 scripts). Serialising that prompt
 * can require six serialized characters per code unit (180,000 total).
 * Another 30 URLs of 2,048 characters each and a 10,000-character envelope
 * fit within 256,000. This is an aggregate transport ceiling, not a promise
 * to accept unbounded URL strings. Every other scanner check
 * (zero-width, instruction phrase, PII) still runs in full on the longer input.
 *
 * Adding an entry here widens the abuse surface for that one tool: justify it
 * against the tool's own schema maximum, never round up "for safety".
 */
const TOOL_INPUT_LENGTH_LIMITS: Readonly<Record<string, number>> = {
  generate_video: 256_000,
};

/** The scan ceiling for one tool's serialised input. Default = CONSTANTS.MAX_LENGTH. */
export function toolInputLengthLimit(toolName: string): number {
  return TOOL_INPUT_LENGTH_LIMITS[toolName] ?? CONSTANTS.MAX_LENGTH;
}

/**
 * Wrap a tool handler with the agent-harness scanner middleware (Task 1.14).
 *
 * Input pass (mode='block', source='mcp_tool_input'):
 *   - Stringify args, feed to scanner.
 *   - On block (zero-width, instruction phrase, excessive length): return
 *     an MCP-shaped `isError: true` result. The underlying handler is NOT
 *     called. Caller sees a domain error, not a thrown exception.
 *
 * Output pass (mode='sanitize', source='mcp_tool_output'):
 *   - Stringify result, feed to scanner. mcp_tool_output role preserves
 *     UUIDs (anchored PII regex) while redacting email / phone / etc.
 *   - On redaction: re-parse the sanitized JSON and return it. On parse
 *     failure, fail closed with a generic tool error so a scanner failure can
 *     never re-expose the content it just classified for redaction.
 *
 * Chains INSIDE `applyScopeEnforcement` — scope check runs first, scanner
 * second, original handler third. The scope-denial path (isError result)
 * skips the scanner because it returns before the handler executes.
 */
export function wrapToolWithScanner(toolName: string, handler: ToolHandler): ToolHandler {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async function scannerWrappedHandler(...handlerArgs: any[]): Promise<any> {
    const args = handlerArgs[0];
    const ctx = handlerArgs[1];

    // 1. Scan input. `args === undefined` is normal for nullary tools; treat
    //    as empty object string so scanner sees something benign.
    const scanArgs = redactBase64Payloads(args);
    const inputText =
      scanArgs === undefined
        ? '{}'
        : typeof scanArgs === 'string'
          ? scanArgs
          : JSON.stringify(scanArgs);
    const inputScan = scanStructuredText(inputText, {
      mode: 'block',
      source: 'mcp_tool_input',
      maxLength: toolInputLengthLimit(toolName),
      user_id: ctx?.userId,
    });
    if (!inputScan.passed) {
      try {
        ctx?.logScan?.(toolName, 'input', inputScan);
      } catch {
        // never block on audit log failure
      }
      return toolError('policy_block', 'Request blocked by the input safety policy.', {
        details: { blocked_patterns: inputScan.flagged_patterns },
        recover_with: [
          inputScan.flagged_patterns.includes('url_reference_pii')
            ? 'Replace URLs that contain sensitive data and retry.'
            : 'Remove instruction-like or unsafe phrasing from the input and retry.',
        ],
      });
    }

    // 2. Execute the underlying handler.
    const caller = getVerifiedMediaCaller();
    const result = await handler(...handlerArgs);

    // 3. Scan output. Output role keeps UUIDs intact via anchored regex.
    let outputText: string | undefined;
    try {
      outputText = JSON.stringify(result);
    } catch {
      // Result was not JSON-serialisable (e.g. contains a BigInt, which
      // throws rather than returning undefined). Fail closed with a clean
      // structured error instead of crashing the handler.
      return withheldOutput(
        'server_error',
        'The response could not be returned safely. Check the existing action state or contact support.'
      );
    }
    if (outputText === undefined) {
      // Result was not JSON-serialisable (e.g. contains a Symbol / function).
      // Skip output scan rather than crash.
      return result;
    }
    const currentCaller = getVerifiedMediaCaller();
    const sameCaller =
      caller &&
      currentCaller &&
      caller.userId === currentCaller.userId &&
      caller.projectId === currentCaller.projectId;
    const references =
      sameCaller && (toolName === 'get_media_url' || toolName === 'upload_media')
        ? getVerifiedMediaReferences(result, caller)
        : [];
    const outputScan = scanStructuredText(
      outputText,
      {
        mode: 'sanitize',
        source: 'mcp_tool_output',
        user_id: ctx?.userId,
      },
      references
    );
    // Never copy signed credentials into scanner audit payloads.
    const outputAudit = references.length ? { ...outputScan, sanitized_text: undefined } : outputScan;
    if (!outputScan.passed) {
      try {
        ctx?.logScan?.(toolName, 'output', outputAudit);
      } catch {
        // never block on audit log failure
      }
      if (outputScan.flagged_patterns.includes('url_reference_pii')) {
        return withheldOutput(
          'policy_block',
          'The response contains a URL with sensitive data and was withheld. The action may already have completed.'
        );
      }
      return withheldOutput(
        'server_error',
        'The response could not pass the output safety checks and was not returned.'
      );
    }
    if (outputScan.sanitized_text !== undefined) {
      try {
        ctx?.logScan?.(toolName, 'output', outputAudit);
      } catch {
        // never block on audit log failure
      }
      try {
        return JSON.parse(outputScan.sanitized_text);
      } catch {
        return withheldOutput(
          'server_error',
          'The response could not be returned safely. Check the existing action state or contact support.'
        );
      }
    }
    return result;
  };
}

/**
 * Wrap server.tool() to inject scope checking before each handler.
 */
export function applyScopeEnforcement(server: McpServer, scopeResolver: () => string[]): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const originalTool = server.tool.bind(server) as (...args: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const originalRegisterTool = (server as any).registerTool?.bind(server) as
    ((...args: any[]) => any) | undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapRegistration = (...args: any[]) => {
    const name = args[0] as string;
    const requiredScope = TOOL_SCOPES[name];

    const handlerIndex = args.findIndex(
      (a: unknown, i: number) => i > 0 && typeof a === 'function'
    );
    if (handlerIndex !== -1) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const originalHandler = args[handlerIndex] as (...handlerArgs: any[]) => any;
      // Scanner wrap chains INSIDE the scope wrap: scope check fires first,
      // then scanner middleware, then the real handler. This composition
      // matters because the scope-denial path returns early (isError result)
      // and we don't want to scan denied calls.
      const scannerWrappedHandler = wrapToolWithScanner(name, originalHandler);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      args[handlerIndex] = async function scopeEnforcedHandler(...handlerArgs: any[]) {
        // Default-deny: if a tool is not in TOOL_SCOPES, reject the call
        if (!requiredScope) {
          return scopeDeniedResult(name, undefined, scopeResolver());
        }
        // Stdio: re-validate the key once its scopes are older than the TTL,
        // so a downgrade or revocation applies to a running process.
        await refreshStdioScopesIfStale();
        const userScopes = scopeResolver();
        // SCOPE_EXEMPT_TOOLS (readiness check) skip only the hasScope gate —
        // a scopeless key must be able to follow the denial guidance that
        // points it at get_account_status. Default-deny above still applies.
        if (!SCOPE_EXEMPT_TOOLS.has(name) && !hasScope(userScopes, requiredScope)) {
          return scopeDeniedResult(name, requiredScope, userScopes);
        }

        // Keep the tool name and any gateway refusal local to this invocation.
        return runWithToolTelemetry(async () => {
          const startedAt = Date.now();
          try {
            const result = truncateResponse(await scannerWrappedHandler(...handlerArgs));
            if (!result?.isError) {
              void logMcpToolInvocation({
                toolName: name,
                status: 'success',
                durationMs: Date.now() - startedAt,
                details: { source: 'wrapper' },
              });
              return result;
            }

            const derived = deriveErrorClassAndOrigin({
              errorType: classifyToolError(result),
              diagnostic: getToolFailureDiagnostic(),
            });
            void logMcpToolInvocation({
              toolName: name,
              status: derived.errorType === 'rate_limited' ? 'rate_limited' : 'error',
              durationMs: Date.now() - startedAt,
              details: {
                source: 'wrapper',
                error_type: derived.errorType,
                error_class: derived.errorClass,
                error_origin: derived.errorOrigin,
                ...(derived.errorCode ? { error_code: derived.errorCode } : {}),
                ...(derived.httpStatus !== undefined ? { http_status: derived.httpStatus } : {}),
              },
            });
            return result;
          } catch (err) {
            void logMcpToolInvocation({
              toolName: name,
              status: 'error',
              durationMs: Date.now() - startedAt,
              details: {
                source: 'wrapper',
                error_type: 'server_error',
                error_class: 'unknown',
                error_origin: 'mcp_server',
                error_code: 'unhandled_exception',
              },
            });
            return toolError(
              'server_error',
              `Tool ${name} hit an unexpected internal error while processing the response. ` +
                'This is usually a transient backend issue or a server/backend version mismatch.',
              {
                details: {
                  tool: name,
                  exception: err instanceof Error ? err.name : typeof err,
                },
                recover_with: [
                  'Retry the call once.',
                  'If it persists, update to the latest @socialneuron/mcp-server release.',
                  'Still failing? Report it: https://github.com/socialneuron/mcp-server/issues',
                ],
              }
            );
          }
        }, name);
      };
    }

    return args;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool = function wrappedTool(...args: any[]) {
    return originalTool(...wrapRegistration(...args));
  };

  if (originalRegisterTool) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server as any).registerTool = function wrappedRegisterTool(...args: any[]) {
      return originalRegisterTool(...wrapRegistration(...args));
    };
  }
}

function scopeDeniedResult(name: string, requiredScope: string | undefined, userScopes: string[]) {
  const challenge = requiredScope
    ? buildWwwAuthenticateHeader({
        issuerUrl: getChallengeIssuerUrl(),
        error: 'insufficient_scope',
        errorDescription: `Tool ${name} requires scope ${requiredScope}.`,
        scope: requiredScope,
      })
    : undefined;

  if (requiredScope) {
    // Plan-aware but neutral: a scopeless key is almost always a plan without
    // MCP, not a broken connection, so say so. Plugin directories (ChatGPT)
    // forbid promoting upgrades or pricing inside tool output, so this names
    // no plans and links no pricing page.
    const tierAdvice =
      userScopes.length === 0
        ? "This connection has no MCP scopes — MCP access isn't enabled for this account. The account owner can check access on the Developers page in Social Neuron, then reconnect."
        : `'${requiredScope}' is not enabled for this connection. The account owner can check access on the Developers page in Social Neuron, then reconnect: remove and re-add the connector and approve the access again, or, if this connection uses an API key, create a new key with that scope.`;
    return toolError('permission_denied', `Tool ${name} requires scope ${requiredScope}.`, {
      details: {
        // Preserve the original field names for existing clients that branch on them.
        error: 'permission_denied',
        tool: name,
        required_scope: requiredScope,
        available_scopes: userScopes,
        developer_url: 'https://socialneuron.com/settings/developer',
      },
      recover_with: [
        tierAdvice,
        "Call get_account_status to see this connection's capabilities and granted scopes.",
        ...(hasScope(userScopes, TOOL_SCOPES.search_tools)
          ? ['Call search_tools with available_only=true to find tools this key can use.']
          : []),
      ],
      ...(challenge ? { meta: { 'mcp/www_authenticate': [challenge] } } : {}),
    });
  }

  return toolError('server_error', `Tool ${name} is not mapped to a required scope.`, {
    details: { error: 'tool_scope_missing', tool: name, available_scopes: userScopes },
    recover_with: ['Contact support; this tool is not mapped to a required scope.'],
  });
}

function getChallengeIssuerUrl(): string {
  if (process.env.OAUTH_ISSUER_URL) return process.env.OAUTH_ISSUER_URL;

  const mcpServerUrl = process.env.MCP_SERVER_URL;
  if (mcpServerUrl) {
    try {
      const parsed = new URL(mcpServerUrl);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      // Fall through to production default.
    }
  }

  return 'https://mcp.socialneuron.com';
}

// ── Response truncation ───────────────────────────────────────────

const RESPONSE_CHAR_LIMIT = 100_000; // ~25K tokens at ~4 chars/token

/**
 * Truncate tool responses that exceed the character limit.
 * Prevents runaway responses from consuming excessive tokens.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function truncateResponse(result: any): any {
  if (!result?.content || !Array.isArray(result.content)) return result;

  let totalChars = 0;
  for (const part of result.content) {
    if (part.type === 'text' && typeof part.text === 'string') {
      totalChars += part.text.length;
    }
  }

  if (totalChars <= RESPONSE_CHAR_LIMIT) return result;

  // Truncate the last text part to fit within the limit
  let remaining = RESPONSE_CHAR_LIMIT;
  const truncated = [];
  for (const part of result.content) {
    if (part.type === 'text' && typeof part.text === 'string') {
      if (remaining <= 0) continue;
      if (part.text.length <= remaining) {
        truncated.push(part);
        remaining -= part.text.length;
      } else {
        truncated.push({
          ...part,
          text:
            part.text.slice(0, remaining) +
            `\n\n[Response truncated: ${totalChars.toLocaleString()} chars exceeded ${RESPONSE_CHAR_LIMIT.toLocaleString()} limit. Use filters to narrow your query.]`,
        });
        remaining = 0;
      }
    } else {
      truncated.push(part);
    }
  }

  return { ...result, content: truncated };
}

/**
 * Register all tool groups on a McpServer instance.
 * @param options.skipScreenshots - Skip screenshot tools (requires local Playwright, unavailable on Railway)
 * @param options.skipApps - Skip MCP App registrations. Pass true for stdio mode: the package
 *   ships the HTML, but interactive app resources are registered on the HTTP surface only.
 */
export function registerAllTools(
  server: McpServer,
  options?: {
    skipScreenshots?: boolean;
    skipApps?: boolean;
    toolProfile?: ToolProfile;
    uiDomain?: boolean;
  }
): void {
  const profile = options?.toolProfile ?? 'full';
  const isHttpMode = options?.skipScreenshots === true || process.env.MCP_TRANSPORT === 'http';
  const studio = isHttpMode && !options?.skipApps && studioViewsEnabled();
  applyToolProfile(server, profile, isHttpMode);
  registerIdeationTools(server, options?.toolProfile ?? 'full');
  registerContentTools(server);
  registerMusicTools(server);
  registerDistributionTools(server);
  registerMediaTools(server, { appsAvailable: !options?.skipApps });
  registerAnalyticsTools(server);
  registerBrandTools(server);
  if (!options?.skipScreenshots) {
    registerScreenshotTools(server);
  }
  registerRemotionTools(server);
  registerInsightsTools(server);
  registerYouTubeAnalyticsTools(server);
  registerCommentsTools(server);
  registerIdeationContextTools(server);
  registerCreditsTools(server);
  registerGenerationOptionsTools(server);
  registerAccountStatusTools(server, profile);
  registerLoopSummaryTools(server);
  registerUsageTools(server);
  registerAutopilotTools(server);
  registerRecipeTools(server);
  registerExtractionTools(server);
  registerQualityTools(server);
  registerVisualQualityTools(server);
  registerPlanningTools(server, options?.toolProfile ?? 'full');
  registerPlanApprovalTools(server);
  registerDiscoveryTools(server, profile, { isHttpMode, skipApps: options?.skipApps });
  registerPipelineTools(server);
  registerSuggestTools(server);
  registerDigestTools(server);
  registerBrandRuntimeTools(server);
  registerCarouselTools(server);
  registerNicheResearchTools(server);
  registerHyperframesTools(server);
  registerConnectionTools(server);
  registerUploadSessionTools(server, { appsAvailable: !options?.skipApps });
  registerSkillsTools(server, options?.toolProfile ?? 'full');
  registerLifecycleTools(server);

  // MCP Apps (interactive UI rendered inside the host).
  // Apps require an HTTP transport — postMessage iframe surfaces in
  // Custom Connectors and other Apps-capable HTTP hosts. The npm package ships
  // the HTML for deployment completeness, but stdio skips app registration.
  if (!options?.skipApps) {
    registerContentCalendarApp(server, { uiDomain: options?.uiDomain });
    registerAnalyticsPulseApp(server, { uiDomain: options?.uiDomain });
    registerUploadSessionApp(server);
    if (process.env.MCP_MEDIA_PREVIEW_APP_ENABLED === 'true') {
      registerMediaPreviewApp(server, { uiDomain: options?.uiDomain });
    }
  }

  // Apply safety annotations to all registered tools (required for connector directories)
  applyAnnotations(server, options?.toolProfile ?? 'full');

  // Apply outputSchema to tools that emit structuredContent (see
  // tool-output-schemas.ts) — without it the SDK strips structuredContent
  // from the result entirely.
  applyOutputSchemas(server);

  if (studio) {
    applyStudioVisibility(server);
  }

  // Admission must also protect calls for names omitted from the SDK registry.
  const sdk = server.server as unknown as {
    _requestHandlers?: Map<string, ToolHandler>;
  };
  const realSdkServer = typeof server.server?.setRequestHandler === 'function';
  if (!realSdkServer) return; // test doubles without an SDK Server
  if (profile === 'openai-review') {
    const listTools = sdk?._requestHandlers?.get('tools/list');
    if (!listTools) {
      throw new Error('OpenAI securitySchemes could not attach: SDK tools/list handler not found.');
    }
    server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
      const result = (await listTools(request, extra)) as ListToolsResult;
      return {
        ...result,
        tools: result.tools.map(tool => ({
          ...tool,
          ...(tool._meta?.securitySchemes ? { securitySchemes: tool._meta.securitySchemes } : {}),
        })),
      };
    });
  }
  const dispatch = sdk?._requestHandlers?.get('tools/call');
  if (!dispatch) {
    // Fail closed: a real SDK Server whose tools/call handler cannot be found
    // (SDK internals changed) would otherwise serve tools without the guard.
    throw new Error('Tool dispatch guard could not attach: SDK tools/call handler not found.');
  }
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const denied = toolDispatchError(name, profile, isHttpMode);
    if (
      denied &&
      !isToolAllowedByProfile(name, profile) &&
      denied.structuredContent.error.error_type === 'permission_denied'
    ) {
      // A profile-hidden tool was never registered (applyToolProfile skips it),
      // so the SDK's own unknown-tool answer is exactly what an unregistered
      // name gets: hidden and unknown are indistinguishable. Local-only tools
      // keep their not_found recovery hint (they are public names).
      return dispatch(request, extra);
    }
    return denied ?? dispatch(request, extra);
  });
}
