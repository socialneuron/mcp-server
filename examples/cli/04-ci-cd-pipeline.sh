#!/usr/bin/env bash
# Example CI/CD pipeline using the Social Neuron CLI.
# Useful for automated content workflows in GitHub Actions, etc.

set -euo pipefail

: "${SOCIALNEURON_API_KEY:?Set SOCIALNEURON_API_KEY}"
# The pre-flight check needs these four settings.
: "${SOCIALNEURON_PRIVACY_POLICY_URL:?Set SOCIALNEURON_PRIVACY_POLICY_URL}"
: "${SOCIALNEURON_TERMS_URL:?Set SOCIALNEURON_TERMS_URL}"
: "${SOCIALNEURON_MAX_CREDITS_PER_RUN:?Set SOCIALNEURON_MAX_CREDITS_PER_RUN}"
: "${SOCIALNEURON_MAX_ASSETS_PER_RUN:?Set SOCIALNEURON_MAX_ASSETS_PER_RUN}"
: "${VIDEO_URL:?Set VIDEO_URL to the public address of the video}"
: "${TITLE:?Set TITLE, which YouTube needs}"
: "${CAPTION:?Set CAPTION}"

# Refresh the sign-ins first, because the pre-flight check fails on an expired one
echo "Refreshing sign-ins..."
socialneuron-mcp sn oauth-refresh --platforms youtube,instagram

# Pre-flight check
echo "Running pre-flight checks..."
socialneuron-mcp sn preflight --check-urls

# Check credits before proceeding
CREDITS=$(socialneuron-mcp sn credits --json)
REMAINING=$(echo "$CREDITS" | jq -er '.balance | floor')
echo "Credits remaining: $REMAINING"

if [ "$REMAINING" -lt 10 ]; then
  echo "Warning: Low credits. Nothing was published."
  exit 0
fi

# Publish content
socialneuron-mcp sn publish \
  --media-url "$VIDEO_URL" \
  --title "$TITLE" \
  --caption "$CAPTION" \
  --platforms youtube,instagram \
  --confirm

echo "Content published successfully."
