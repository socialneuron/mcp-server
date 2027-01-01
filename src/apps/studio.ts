/** Studio is opt-in. The original rollout retains the existing reviewed addresses. */
export function studioViewsEnabled(): boolean {
  return process.env.MCP_STUDIO_VIEWS_ENABLED === 'true';
}

/** ChatGPT caches HTML and CSP by resource URI. Give an independently reviewed Studio
 * release a fresh key and retain both the legacy and private-image namespaces on rollback. */
export function versionedStudioEnabled(): boolean {
  return studioViewsEnabled() && process.env.MCP_STUDIO_VERSIONED_RESOURCES_ENABLED === 'true';
}

export function studioResourceUri(legacy: string): string {
  return versionedStudioEnabled()
    ? legacy.replace('/mcp-app.html', '/studio-1/mcp-app.html')
    : legacy;
}

/** Never fill a new cache key with a fallback from the old release. */
export function appFolders(app: string): string[] {
  if (!studioViewsEnabled()) return [app];
  return versionedStudioEnabled() ? ['studio'] : ['studio', app];
}
