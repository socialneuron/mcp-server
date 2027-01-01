import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { studioViewsEnabled } from './studio.js';
import type { McpAddress } from '../lib/directory-endpoint.js';

/** Validate deployment configuration without including its value in errors. */
function readAppUiDomain(): string | undefined {
  const configured = process.env.MCP_APP_UI_DOMAIN?.trim();
  if (!configured) return undefined;

  const invalid = () =>
    new Error(
      'MCP_APP_UI_DOMAIN must be an HTTPS origin without credentials, path, query or fragment'
    );
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw invalid();
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    configured.includes('\\') ||
    !/^https:\/\/[^/?#]+\/?$/i.test(configured)
  )
    throw invalid();
  return url.origin;
}

// HTTP imports the resource modules before starting its listener. Reject bad
// deployment configuration here rather than reporting healthy and failing each session.
readAppUiDomain();

/**
 * MCP_APP_UI_DOMAIN is an origin of our own, which ChatGPT accepts. Claude only
 * accepts a hash of the connector URL and shows an error for anything else, so
 * its sessions must not receive the field. It is optional there.
 */
export function clientAcceptsUiDomain(
  address: McpAddress,
  client: { name?: unknown; userAgent?: string }
): boolean {
  if (address === 'directory') return false;
  return ![client.name, client.userAgent].some(
    value => typeof value === 'string' && /claude|anthropic/i.test(value)
  );
}

export interface AppUiOptions {
  /** False leaves `ui.domain` out; see clientAcceptsUiDomain. */
  uiDomain?: boolean;
}

export function requireAppUiDomain() {
  const domain = readAppUiDomain();
  // A self-hosted production HTTP server need not be an Apps release.
  if (!domain && (studioViewsEnabled() || process.env.MCP_APPS_RELEASE_MODE === 'true')) {
    throw new Error(
      'MCP_APP_UI_DOMAIN must be configured as an explicit HTTPS origin for hosted Apps'
    );
  }
  return domain;
}

/** Shared resource metadata for the views served by this plugin deployment. */
export function appUiMetadata(
  csp: {
    connectDomains: string[];
    resourceDomains: string[];
    frameDomains: string[];
  },
  { uiDomain = true }: AppUiOptions = {}
): { ui: { csp: typeof csp; domain?: string } } {
  const domain = uiDomain ? requireAppUiDomain() : undefined;
  return { ui: { csp, ...(domain ? { domain } : {}) } };
}

/**
 * Tool-side link to a UI resource, in every spelling a host reads: the MCP Apps
 * nested and flat keys, and the Apps SDK output template used by window.openai hosts.
 */
export function appToolMetadata(uri: string): {
  'ui/resourceUri': string;
  ui: { resourceUri: string };
  'openai/outputTemplate': string;
} {
  return {
    'ui/resourceUri': uri,
    ui: { resourceUri: uri },
    'openai/outputTemplate': uri,
  };
}

/** The interactive view calls these reads using MCP Apps or the legacy host bridge.
 * Scope enforcement remains on the server. Never apply this helper to a paid or write tool. */
export function viewReadMetadata(uri?: string) {
  return {
    ...(uri ? appToolMetadata(uri) : {}),
    ui: { ...(uri ? { resourceUri: uri } : {}), visibility: ['model', 'app'] },
    'openai/widgetAccessible': true,
  };
}

const studioReads = new Set([
  'get_media_url',
  'check_status',
  'open_analytics_pulse',
  'open_content_calendar',
]);

/** Hosts default an omitted visibility to model AND app. Opt in only the four reads
 * used by Studio, including tools registered through the legacy SDK overload. */
export function applyStudioVisibility(server: McpServer, progressUri?: string) {
  const registry = (
    server as unknown as {
      _registeredTools?: Record<
        string,
        {
          _meta?: Record<string, unknown> & { ui?: { resourceUri?: string } };
          update: (changes: Record<string, unknown>) => void;
        }
      >;
    }
  )._registeredTools;
  if (!registry && server.server) throw new Error('Studio tool visibility could not be applied.');
  for (const [name, tool] of Object.entries(registry ?? {})) {
    const meta = tool._meta ?? {};
    if (studioReads.has(name)) {
      tool.update({ _meta: { ...meta, ...viewReadMetadata(meta.ui?.resourceUri) } });
      continue;
    }
    const kind = name === 'generate_image' ? 'image' : name === 'generate_video' ? 'video' : null;
    const binding =
      kind && progressUri
        ? {
            ...appToolMetadata(progressUri),
            'openai/toolInvocation/invoking': 'Starting your ' + kind,
            'openai/toolInvocation/invoked':
              kind === 'image' ? 'Image request returned' : 'Video request returned',
          }
        : undefined;
    tool.update({
      _meta: {
        ...meta,
        ...binding,
        ui: { ...meta.ui, ...binding?.ui, visibility: ['model'] },
        ...(meta['openai/widgetAccessible'] ? { 'openai/widgetAccessible': false } : {}),
      },
    });
  }
}
