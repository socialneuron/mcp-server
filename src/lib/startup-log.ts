/**
 * Severity-correct startup/session logging.
 *
 * Successful startup events (annotations applied, output schemas applied)
 * are informational, but Railway classifies log level by stream: stderr
 * renders as `error` and pollutes the error-filtered view. In HTTP mode
 * these lines belong on stdout (info).
 *
 * In stdio transport, stdout is the JSON-RPC channel the MCP client parses
 * from process spawn — any stdout write corrupts the stream (pydantic
 * "Invalid JSON" / tools-list registers 0 tools). There, stderr is the ONLY
 * safe stream regardless of severity, so we keep console.error.
 */
export function logStartupInfo(message: string): void {
  if (process.env.SN_CLI_QUIET === '1') {
    return;
  }
  if (process.env.MCP_TRANSPORT === 'http') {
    console.info(message);
  } else {
    console.error(message);
  }
}
