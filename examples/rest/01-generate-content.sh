#!/usr/bin/env bash
# Generate text content (script, caption, blog, hook) via the REST API.
# Requires: curl, jq
# Scope: mcp:write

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

# Generate a TikTok script
call_tool generate_content '{
  "prompt": "5 productivity tips for remote workers",
  "platform": "tiktok",
  "content_type": "script"
}' | jq -r '.content[0].text'
