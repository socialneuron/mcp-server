#!/usr/bin/env bash
# Schedule a post to several platforms. This schedules a real post.
# Requires: curl, jq
# Scope: mcp:distribute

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

# TikTok also needs platform_metadata.tiktok.privacy_status, so it is left out here.
# Schedule for 24 hours from now. Leave schedule_at out to publish at once.
SCHEDULE_AT=$(jq -nr 'now + 86400 | todate')

call_tool schedule_post "$(jq -n --arg at "$SCHEDULE_AT" '{
  media_url: "https://example.com/my-video.mp4",
  media_type: "VIDEO",
  caption: "5 productivity tips that changed my life #productivity #remotework",
  title: "5 Game-Changing Productivity Tips",
  platforms: ["youtube", "instagram"],
  schedule_at: $at,
  response_format: "json"
}')" | jq '.content[0].text | fromjson | .data'
