/**
 * API key validation for the MCP server.
 *
 * Validates keys against the mcp-auth Edge Function, which checks the
 * SHA-256 hash against the `api_keys` table.
 */

import { getSupabaseUrl, getSupabasePublicKey } from '../lib/supabase.js';
import { parseCredentialProjectIds } from '../lib/request-context.js';

export interface ValidateApiKeyResult {
  valid: boolean;
  userId?: string;
  scopes?: string[];
  email?: string;
  expiresAt?: string;
  error?: string;
  /** Local configuration failure, not a rejected user credential. */
  configurationError?: boolean;
  /**
   * The key's own project scope, resolved server-side by mcp-auth's
   * validate-key-public (server-side). Null/absent
   * for unscoped keys. Consumed by getDefaultProjectId() in lib/supabase.ts
   * so a project-scoped key never has its own project guessed incorrectly.
   */
  projectId?: string | null;
  /** The brands this key may act on. Absent or null means no set. */
  projectIds?: string[] | null;
  /**
   * True when the failure was TRANSIENT (network blip, 429 rate-limit, 5xx) —
   * the key is not necessarily invalid. Callers should NOT push the user to
   * re-authenticate on a retryable failure.
   */
  retryable?: boolean;
}

/**
 * Revoke a key by presenting it (mcp-auth `revoke-by-token`). True when the server confirmed; false when
 * it could not be reached or refused, so the key may still work and still count toward the plan.
 */
export async function revokeApiKey(apiKey: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    // Inside the try: an unusable address throws, and that must not stop a sign-out.
    const supabaseUrl = getSupabaseUrl();
    const anonKey = getSupabasePublicKey(supabaseUrl);
    if (!anonKey) return false;
    // Sending the stored key to the fixed first-party auth endpoint is how it is revoked.
    // codeql[js/file-access-to-http]
    const response = await fetch(`${supabaseUrl}/functions/v1/mcp-auth?action=revoke-by-token`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', apikey: anonKey },
      body: JSON.stringify({ token: apiKey }),
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { success?: unknown } | null;
    return body?.success === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const VALIDATE_MAX_RETRIES = 2; // 3 attempts total
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Validate an API key against the mcp-auth Edge Function.
 *
 * Distinguishes TRANSIENT failures (network/429/5xx — retried with backoff and
 * reported `retryable: true`) from GENUINE auth failures (401/403 = invalid /
 * expired / revoked → `retryable: false`). This stops a momentary connectivity
 * hiccup from looking like "your key died, re-login".
 */
export async function validateApiKey(apiKey: string, _attempt = 0): Promise<ValidateApiKeyResult> {
  const supabaseUrl = getSupabaseUrl();
  try {
    const anonKey = getSupabasePublicKey(supabaseUrl);
    if (!anonKey) {
      return {
        valid: false,
        retryable: false,
        configurationError: true,
        error: 'Missing public project key. Set SOCIALNEURON_PUBLISHABLE_KEY.',
      };
    }

    // Sending the locally stored Social Neuron API key to the fixed first-party auth
    // endpoint is the intended validation protocol; the URL cannot be request-controlled.
    // codeql[js/file-access-to-http]
    const response = await fetch(
      `${supabaseUrl}/functions/v1/mcp-auth?action=validate-key-public`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          apikey: anonKey,
        },
        body: JSON.stringify({ api_key: apiKey }),
      }
    );

    if (!response.ok) {
      // 429 (rate-limited) and 5xx (server) are transient — the key is fine.
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && _attempt < VALIDATE_MAX_RETRIES) {
        await sleep(300 * (_attempt + 1));
        return validateApiKey(apiKey, _attempt + 1);
      }
      return {
        valid: false,
        retryable,
        error: `Validation failed (HTTP ${response.status}).`,
      };
    }

    const result = (await response.json()) as ValidateApiKeyResult;
    if (!result.valid) {
      return {
        valid: false,
        retryable: false,
        error: 'API key is invalid, expired, or revoked.',
      };
    }
    // A malformed set is a refusal, not an outage, and is never read as unscoped.
    let projectIds: string[] | null;
    try {
      projectIds = parseCredentialProjectIds(result.projectIds);
    } catch {
      return {
        valid: false,
        retryable: false,
        error: 'API key is invalid, expired, or revoked.',
      };
    }
    return projectIds ? { ...result, projectIds } : result;
  } catch {
    // Network/transport error — transient; retry with backoff before giving up.
    if (_attempt < VALIDATE_MAX_RETRIES) {
      await sleep(300 * (_attempt + 1));
      return validateApiKey(apiKey, _attempt + 1);
    }
    return {
      valid: false,
      retryable: true,
      error: 'Authentication service is temporarily unavailable.',
    };
  }
}
