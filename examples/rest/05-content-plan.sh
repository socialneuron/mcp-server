#!/usr/bin/env bash
# Create a content plan, review it, preview the schedule, and send it for approval.
# Requires: curl, jq
# Scope: mcp:read, mcp:write, mcp:distribute

set -euo pipefail

API_KEY="${SOCIALNEURON_API_KEY:?Set SOCIALNEURON_API_KEY}"
PROJECT_ID="${SOCIALNEURON_PROJECT_ID:?Set SOCIALNEURON_PROJECT_ID}"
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

# 1. Generate a 7-day content plan. It is saved to the project as a draft.
echo "=== Creating content plan ==="
PLAN_ID=$(call_tool plan_content_week "$(jq -n --arg project "$PROJECT_ID" '{
  topic: "AI productivity tools for solopreneurs",
  platforms: ["youtube", "tiktok", "instagram"],
  days: 7,
  project_id: $project,
  response_format: "json"
}')" | jq -er '.content[0].text | fromjson | .data.plan_id')
echo "Plan created: $PLAN_ID"

PLAN_ARGS=$(jq -n --arg plan "$PLAN_ID" --arg project "$PROJECT_ID" \
  '{plan_id: $plan, project_id: $project, response_format: "json"}')

# 2. Review the plan
echo ""
echo "=== Plan details ==="
call_tool get_content_plan "$PLAN_ARGS" | jq '.content[0].text | fromjson | .data'

# 3. Preview the schedule. Do this before step 4: once a plan is waiting for approval,
#    schedule_content_plan returns an error until at least one post is approved.
echo ""
echo "=== Schedule preview ==="
call_tool schedule_content_plan "$(echo "$PLAN_ARGS" | jq '. + {auto_slot: true, dry_run: true}')" |
  jq '.content[0].text | fromjson | .data'

# 4. Send every post for approval. Answer each one with respond_plan_approval or in the app,
#    then call schedule_content_plan again without dry_run to schedule the approved posts.
echo ""
echo "=== Sending for approval ==="
call_tool submit_content_plan_for_approval "$PLAN_ARGS" | jq '.content[0].text | fromjson | .data'
