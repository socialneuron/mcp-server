#!/usr/bin/env bash
# Extract brand identity from a URL, and read the saved brand profile.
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

# A new account can get a plain message, such as "no data yet", in place of JSON.
show_result() {
  jq -r '.content[0].text | . as $text | try (fromjson | .data) catch $text'
}

# 1. Extract brand from website
echo "=== Extracting brand identity ==="
call_tool extract_brand '{"url": "https://example.com", "response_format": "json"}' |
  show_result

# 2. Get current brand profile
echo ""
echo "=== Current brand profile ==="
call_tool get_brand_profile '{"response_format": "json"}' |
  show_result
