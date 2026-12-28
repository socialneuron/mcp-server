# CLI Guide

The Social Neuron CLI provides terminal access to the public stdio tools available in the npm package, including two local screen-capture tools. Interactive hosted MCP App tools are not exposed over stdio.

## Installation

```bash
# Run directly (no install needed)
npx @socialneuron/mcp-server <command>

# Or install globally
npm install -g @socialneuron/mcp-server
socialneuron-mcp <command>
```

## Authentication

```bash
# Browser OAuth flow (recommended)
socialneuron-mcp login

# Device code flow (headless environments)
socialneuron-mcp login --device

# API key paste (CI/CD)
socialneuron-mcp login --paste

# Check current user
socialneuron-mcp whoami

# Verify connection
socialneuron-mcp health
```

> `setup` is accepted as an alias of `login` for backwards compatibility.

Credentials are stored in your OS keychain (macOS Keychain, Linux secret-tool).

## Commands

Every command below starts with `sn`. Run it through the installed binary, for example `socialneuron-mcp sn system credits`, or with `npx @socialneuron/mcp-server sn system credits`. YouTube posts need a `--title`.

### Content

```bash
# Check the settings, accounts and text, then publish if they all pass
sn content e2e --media-url <url> --title <text> --caption <text> --platforms instagram,youtube --confirm

# Publish content
sn publish --media-url <url> --caption <text> --platforms <list> --confirm

# Quality check before publishing
sn content quality-check --caption <text> --platforms instagram
```

`sn content e2e` needs two settings, and `sn account preflight` needs all four:

| Environment variable | Value |
|---|---|
| `SOCIALNEURON_PRIVACY_POLICY_URL` | Your privacy policy's `https` address |
| `SOCIALNEURON_TERMS_URL` | Your terms' `https` address |
| `SOCIALNEURON_MAX_CREDITS_PER_RUN` | A positive number (`preflight` only) |
| `SOCIALNEURON_MAX_ASSETS_PER_RUN` | A positive number (`preflight` only) |

### Analytics

```bash
# List posts with analytics
sn analytics posts [--days 30] [--json]

# Refresh platform analytics
sn analytics refresh-analytics

# Growth loop summary
sn analytics loop [--json]
```

### System

```bash
# Check an async job
sn system status --job-id <id> [--json]

# View credit balance
sn system credits [--json]

# MCP usage statistics
sn system usage [--json]

# Autopilot configuration
sn system autopilot [--json]
```

### Discovery

```bash
# List all tools
sn discovery tools

# Filter by module
sn discovery tools --module analytics

# Filter by scope
sn discovery tools --scope mcp:write

# Version, sign-in, credits and tool count
sn discovery info
```

### Planning

```bash
# List, view and approve content plans
sn content plan list
sn content plan view --plan-id <id>
sn content plan approve --plan-id <id>
```

### Account

```bash
# Check platform connections
sn account preflight

# OAuth token health
sn account oauth-health

# Refresh OAuth tokens
sn account oauth-refresh --platforms instagram
```

## JSON Output

Add `--json` to any command for machine-readable output:

```bash
sn system credits --json | jq '.balance'
```

## CI/CD Integration

### GitHub Actions

```yaml
name: Weekly Content Report
on:
  schedule:
    - cron: '0 9 * * 1'  # Monday 9am
jobs:
  report:
    runs-on: ubuntu-latest
    env:
      SOCIALNEURON_API_KEY: ${{ secrets.SN_API_KEY }}
    steps:
      - run: npx @socialneuron/mcp-server sn analytics loop --json > growth-loop.json
      - run: npx @socialneuron/mcp-server sn system credits --json > credits.json
```

## Common Workflows

### Check, Then Publish

```bash
# 1. Check the text. It exits with an error if the score is below 26 out of 35 or one category is too weak.
sn content quality-check \
  --title "Plan a week of posts in 30 minutes" \
  --caption "How we plan a week of posts in 30 minutes: our workflow, step by step. Save it for your next planning session." \
  --platforms instagram,youtube

# 2. Publish the same text
sn content publish \
  --media-url "https://example.com/my-video.mp4" \
  --title "Plan a week of posts in 30 minutes" \
  --caption "How we plan a week of posts in 30 minutes: our workflow, step by step. Save it for your next planning session." \
  --platforms instagram,youtube \
  --confirm
```

### Analytics Report

```bash
# Check credits
sn system credits --json

# Get analytics
sn analytics posts --days 30 --json

# Get optimization recommendations
sn analytics loop --json
```
