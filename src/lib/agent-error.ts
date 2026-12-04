export interface AgentErrorBody {
  error: string;
  error_code: string;
  message: string;
  recover_with: string[];
  error_description?: string;
  [key: string]: unknown;
}

/** Build one stable JSON envelope for errors an automated client must recover from. */
export function buildAgentError(
  code: string,
  message: string,
  recoverWith: string[],
  details: Record<string, unknown> = {}
): AgentErrorBody {
  return {
    error: code,
    error_code: code,
    message,
    recover_with: [...recoverWith],
    ...details,
  };
}
