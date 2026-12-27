#!/usr/bin/env bash
# Fetch analytics, insights, and best posting times.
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

echo "=== Post performance (last 30 days) ==="
call_tool fetch_analytics '{"days": 30, "platform": "youtube", "response_format": "json"}' |
  show_result

echo ""
echo "=== Insights ==="
call_tool get_performance_insights '{"days": 30, "response_format": "json"}' |
  show_result

echo ""
echo "=== Best posting times ==="
call_tool get_best_posting_times '{"platform": "tiktok", "response_format": "json"}' |
  show_result
