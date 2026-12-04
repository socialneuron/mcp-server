/**
 * Classify body-parser errors in the global Express error handler (#3385
 * re-derived): a client sending malformed JSON is a 4xx client error, not an
 * exception — capturing it in Sentry is pure noise, and body-parser errors
 * carry the raw request body as an own property that Sentry would serialize
 * into extras (the beforeSend scrubber strips event.request.data but not
 * error own-properties).
 *
 * Pure module so the classification is unit-testable without booting Express.
 */

export type BodyParserErrorResponse = {
  status: number;
  body: { error: string; error_description: string };
} | null;

export function classifyBodyParserError(
  err: Error & { status?: number; statusCode?: number; type?: string }
): BodyParserErrorResponse {
  const status = err.status ?? err.statusCode;
  if (status === 413 || err.type === 'entity.too.large') {
    return {
      status: 413,
      body: {
        error: 'payload_too_large',
        error_description: 'Request body exceeds the allowed JSON limit.',
      },
    };
  }
  // Malformed client JSON (body-parser: entity.parse.failed, status 400).
  if (err.type === 'entity.parse.failed') {
    return {
      status: 400,
      body: {
        error: 'invalid_json',
        error_description: 'Request body is not valid JSON.',
      },
    };
  }
  // Everything else stays on the capture path.
  return null;
}
