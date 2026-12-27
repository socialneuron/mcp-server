#!/usr/bin/env bash
# Generate a video (async) and poll until it is ready. Uses credits.
# Requires: curl, jq
# Scope: mcp:write, mcp:read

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

# 1. Start video generation. The result carries a job ID.
echo "Starting video generation..."
JOB_ID=$(call_tool generate_video '{
  "prompt": "A timelapse of a sunrise over mountains with fog rolling through valleys",
  "model": "seedance-2-fast",
  "aspect_ratio": "16:9",
  "duration": 5,
  "response_format": "json"
}' | jq -er '.content[0].text | fromjson | .data.jobId')
echo "Job started: $JOB_ID"

# 2. Poll for completion
while true; do
  JOB=$(call_tool check_status "$(jq -n --arg id "$JOB_ID" '{job_id: $id, response_format: "json"}')" |
    jq '.content[0].text | fromjson | .data')
  STATUS=$(echo "$JOB" | jq -r '.status')
  echo "  Status: $STATUS"

  case "$STATUS" in
    completed)
      echo "$JOB" | jq -r '.result_url'
      break
      ;;
    failed | cancelled | canceled)
      echo "$JOB" | jq -r '.error' >&2
      exit 1
      ;;
  esac

  sleep 15
done
