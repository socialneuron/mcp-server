#!/usr/bin/env bash
# List the hosted tools, filter them, and call any of them by name.
# Requires: curl, jq
# Scope: mcp:read

set -euo pipefail

API_KEY="${SOCIALNEURON_API_KEY:?Set SOCIALNEURON_API_KEY}"
BASE="https://mcp.socialneuron.com/v1"

# Every tool uses the same route: POST /v1/tools/{name}, with its arguments as JSON.
call_tool() {
  local response
  if ! response=$(curl -sS --fail-with-body "$BASE/tools/$1" \
    -H "Authorization: Bearer $API_KEY" \
    -H "Content-Type: application/json" \
    -d "$2"); then
    echo "$1 failed: $response" >&2
    return 1
  fi
  echo "$response"
}

# 1. List available tools
echo "=== Available tools ==="
TOOLS=$(curl -sS --fail-with-body "$BASE/tools" -H "Authorization: Bearer $API_KEY")
echo "$TOOLS" | jq '.tools | length'

# 2. Filter the list by module, scope or keyword. The server always returns every tool.
echo ""
echo "=== Content tools ==="
echo "$TOOLS" | jq -r '.tools[] | select(.module == "content") | .name'

echo ""
echo "=== Tools that mention brand ==="
echo "$TOOLS" | jq -r '.tools[] | select("\(.name) \(.description)" | test("brand"; "i")) | .name'

# 3. Execute a tool
echo ""
echo "=== Running quality_check ==="
call_tool quality_check '{
  "caption": "Check out our new AI tool! #ai #tech",
  "platforms": ["instagram"],
  "response_format": "json"
}' | jq '.content[0].text | fromjson | .data'

# 4. Check credit balance
echo ""
echo "=== Credits ==="
call_tool get_credit_balance '{"response_format": "json"}' |
  jq '.content[0].text | fromjson | .data'
