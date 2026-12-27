#!/usr/bin/env bash
# List YouTube comments. With COMMENT_ID set, also reply to it and publish it.
# Requires: curl, jq
# Scope: mcp:comments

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

# 1. List recent comments
echo "=== Recent comments ==="
call_tool list_comments '{"max_results": 10, "response_format": "json"}' |
  jq '.content[0].text | fromjson | .data'

if [ -z "${COMMENT_ID:-}" ]; then
  echo "Set COMMENT_ID to reply to a comment and publish it."
  exit 0
fi

# 2. Reply to a comment. The reply is public.
echo ""
echo "=== Replying to comment ==="
call_tool reply_to_comment "$(jq -n --arg id "$COMMENT_ID" '{
  parent_id: $id,
  text: "Thanks for watching! Glad you found it helpful.",
  response_format: "json"
}')" | jq '.content[0].text | fromjson | .data'

# 3. Moderate a comment (published or rejected)
echo ""
echo "=== Moderating comment ==="
call_tool moderate_comment "$(jq -n --arg id "$COMMENT_ID" '{
  comment_id: $id,
  moderation_status: "published",
  response_format: "json"
}')" | jq '.content[0].text | fromjson | .data'
