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

/** Shared resource metadata for the views served by this plugin deployment. */
export function appUiMetadata(csp: {
  connectDomains: string[];
  resourceDomains: string[];
  frameDomains: string[];
}): { ui: { csp: typeof csp; domain?: string } } {
  const domain = readAppUiDomain();
  return { ui: { csp, ...(domain ? { domain } : {}) } };
}
