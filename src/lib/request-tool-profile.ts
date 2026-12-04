import type { RequestHandler } from 'express';
import { resolveToolProfile, type ToolProfile } from './tool-profile.js';

export const TOOL_PROFILE_HEADER = 'X-Social-Neuron-Tool-Profile';

/** Public client configuration narrows tools; it never replaces authorization. */
export function createToolProfileMiddleware(
  deployment: ToolProfile,
  sessionProfile: (sessionId: string) => ToolProfile | undefined
): RequestHandler {
  return (req, res, next) => {
    res.vary(TOOL_PROFILE_HEADER);
    // Headerless entries must also partition later session-derived profiles.
    res.vary('Mcp-Session-Id');
    const raw = req.headers[TOOL_PROFILE_HEADER.toLowerCase()];
    let selected: ToolProfile | undefined;
    try {
      // Node joins duplicate custom headers with a comma. Never accept an
      // array, empty value, unknown value, or silently fall back to full.
      if (raw !== undefined) {
        if (typeof raw !== 'string' || !raw || raw.includes(',')) throw new Error();
        selected = resolveToolProfile(raw);
        if (deployment !== 'full' && selected !== deployment) throw new Error();
      }
      const id = req.headers['mcp-session-id'];
      if (id !== undefined) res.setHeader('Cache-Control', 'no-store');
      const bound = typeof id === 'string' ? sessionProfile(id) : undefined;
      if (bound && selected && bound !== selected) throw new Error();
      // Public submission rejects custom headers. Every headerless HTTP
      // client receives the same reviewable surface, not scanner-specific tools.
      const httpDefault = deployment === 'full' ? 'openai-review' : deployment;
      res.locals.toolProfile = bound ?? selected ?? httpDefault;
    } catch {
      res
        .status(400)
        .json({ error: 'invalid_tool_profile', message: 'Invalid or mismatched tool profile.' });
      return;
    }
    next();
  };
}
