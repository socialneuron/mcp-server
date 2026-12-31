# @socialneuron/mcp-server

> Public MCP tools for AI-powered social media management. Create content, schedule posts, track analytics, and optimize performance — all from Claude Code or any MCP client.

[![npm version](https://img.shields.io/npm/v/@socialneuron/mcp-server)](https://www.npmjs.com/package/@socialneuron/mcp-server)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## Quick Start

### 1. Authenticate

```bash
npx -y @socialneuron/mcp-server login --device
```

This opens your browser to authorize access. Included with the 14-day no-card trial and Starter ($19/mo) or higher. See [pricing](https://socialneuron.com/pricing).

### 2. Add to Claude Code

```bash
claude mcp add socialneuron -- npx -y @socialneuron/mcp-server
```

<details>
<summary><strong>Claude Desktop</strong></summary>

Add to your `claude_desktop_config.json`:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux**: `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "socialneuron": {
      "command": "npx",
      "args": ["-y", "@socialneuron/mcp-server"]
    }
  }
}
```
</details>

<details>
<summary><strong>VS Code</strong></summary>

Add to `.vscode/mcp.json` in your workspace:

```json
{
  "servers": {
    "socialneuron": {
      "command": "npx",
      "args": ["-y", "@socialneuron/mcp-server"]
    }
  }
}
```
</details>

<details>
<summary><strong>Cursor</strong></summary>

Add to `.cursor/mcp.json` in your workspace:

```json
{
  "mcpServers": {
    "socialneuron": {
      "command": "npx",
      "args": ["-y", "@socialneuron/mcp-server"]
    }
  }
}
```
</details>

### 3. Start using

Ask Claude: "What content should I post this week?" or "Schedule my latest video to YouTube and TikTok"

## What You Can Do

Ask Claude things like:

- "Generate 5 content ideas about sustainable fashion for Gen Z"
- "Create a 30-second video ad for my product launch"
- "Schedule this post to X and Bluesky at 9am tomorrow"
- "Show me my best-performing content this month"
- "What are the trending topics in my niche right now?"
- "Check my analytics and suggest improvements"
- "Set up autopilot to post 3 times per week"

## Tool Categories

The npm package exposes public tools over stdio, including two local screen-capture tools. The hosted HTTP service exposes interactive MCP Apps alongside the hosted tool catalog (see the live [server card](https://mcp.socialneuron.com/.well-known/mcp/server-card.json) for the current hosted count and schema list). Requires Node 22.23.5+, Node 24.22.1+, or Node 26.12.1+. The hosted service version and reviewed tool inventory are recorded in `server.json.hosted`.

These tools are available to AI agents (Claude, Cursor, etc.) via the MCP protocol.

### Content Lifecycle

| Category | Tools | What It Does |
|----------|-------|-------------|
| Ideation | generate_content, fetch_trends, adapt_content, get_ideation_context | AI-powered content ideas and trend research |
| Content | generate_video, generate_image, generate_music, generate_voiceover, generate_carousel, check_status, create_storyboard | Video, image, music, voiceover, and carousel creation across multiple AI model families |
| Distribution | schedule_post, reschedule_post, schedule_content_plan, find_next_slots, list_connected_accounts, list_recent_posts | Project-scoped multi-platform publishing, scheduling, rescheduling, and slot optimization |
| Analytics | fetch_analytics, refresh_platform_analytics | Performance tracking across all platforms |
| Insights | get_performance_insights, get_best_posting_times | Data-driven content optimization |

### Management & Optimization

| Category | Tools | What It Does |
|----------|-------|-------------|
| Brand | extract_brand, get_brand_profile, save_brand_profile, update_platform_voice | Brand identity and voice management |
| Comments | list_comments, reply_to_comment, post_comment, moderate_comment, delete_comment | Social engagement management |
| Lifecycle | cancel_async_job, cancel_scheduled_post, delete_carousel, delete_content_plan, delete_autopilot_config | Confirmed, project-scoped cancellation and cleanup with explicit refund status |
| Planning | plan_content_week, save_content_plan, get_content_plan, update_content_plan, submit_content_plan_for_approval | Content calendar and approval workflows |
| Plan Approvals | create_plan_approvals, respond_plan_approval, list_plan_approvals | Review and approve content plans |
| Autopilot | list_autopilot_configs, get_autopilot_status, update_autopilot_config | Automated content scheduling |
| Quality | quality_check, quality_check_plan | Pre-publish content validation |
| Credits | get_credit_balance, get_budget_status, get_generation_options | Usage and budget tracking |
| Loop | get_loop_summary | Closed-loop optimization feedback |

### Utilities

| Category | Tools | What It Does |
|----------|-------|-------------|
| Extraction | extract_url_content | Extract content from URLs, YouTube, articles |
| Screenshots | capture_app_page, capture_screenshot | Visual documentation and monitoring |
| Video templates | list_compositions, render_template_video | List templates and queue cloud renders |
| Usage | get_mcp_usage | API usage monitoring |
| YouTube | fetch_youtube_analytics | YouTube-specific deep analytics |
| Discovery | search_tools | Find tools by keyword with progressive detail levels (saves 98% tokens vs loading all tools) |

### Interactive MCP Apps (hosted HTTP)

| App | Open tool | Purpose |
|-----|-----------|---------|
| Content Calendar | `open_content_calendar` | Project-scoped calendar, quick create, and drag-to-reschedule |
| Analytics Pulse | `open_analytics_pulse` | Project-scoped KPI, platform-mix, and top-post performance dashboard |

Apps render only in MCP hosts that support the MCP Apps extension. All underlying data and write operations remain ordinary scoped tools, so hosts without interactive UI can use the same workflows through text/tool calls.

## Authentication

Three auth methods, in order of recommendation:

### Device Code (Recommended)

```bash
npx -y @socialneuron/mcp-server login --device
```

Opens browser, you approve, CLI receives API key automatically.

### Browser Flow

```bash
npx -y @socialneuron/mcp-server login
```

Browser-based OAuth flow.

### API Key Paste

```bash
npx -y @socialneuron/mcp-server login --paste
```

Generate a key at socialneuron.com/settings/developer, paste it in.

Keys are stored in your OS keychain (macOS Keychain, Linux secret-tool) or a file fallback created with owner-only permissions where the operating system supports them.

> **Windows users**: The file fallback (`~/.config/social-neuron/credentials.json`) does not have strong permission enforcement on NTFS. For production use on Windows, set the `SOCIALNEURON_API_KEY` environment variable instead.

## Pricing

MCP access is included with the 14-day no-card trial (300 credits) and Starter ($19/mo) or higher; REST API access requires Pro ($49/mo) or higher:

| Plan | Price | Credits/mo | MCP/API Access |
|------|-------|-----------|------------|
| Free | $0 | 50 | — (14-day no-card trial includes 300 credits + MCP: Read, Analytics, Write, Distribute) |
| Starter | $19/mo | 500 | MCP: Read + Analytics + Write + Distribute (2 keys) |
| Pro | $49/mo | 1,500 | MCP & REST API: Read + Analytics + Write + Distribute (2 keys) |
| Team | $99/mo | 3,500 | Full MCP & REST API + 5 keys |
| Agency | $249/mo | 10,000 | Full MCP & REST API + 20 keys |

Sign up at [socialneuron.com/pricing](https://socialneuron.com/pricing).

## Optional HTTP monitoring

The CLI and stdio server require no monitoring SDK. For a self-hosted HTTP server with
`SENTRY_DSN` configured, install `@sentry/node@^11.12.0` alongside this package. Startup
stops if monitoring is requested and the compatible SDK is unavailable. With no DSN
or with telemetry disabled, the HTTP server skips loading the SDK.

## Scopes

Each API key inherits scopes from your plan. Tools require specific scopes to execute.

| Scope | What you can do |
|-------|----------------|
| `mcp:read` | Analytics, insights, brand profiles, content plans, quality checks, screenshots, usage stats, credit balance |
| `mcp:write` | Generate content (video, image, voiceover, carousel), create storyboards, save brand profiles, plan content |
| `mcp:distribute` | Schedule posts, publish content plans |
| `mcp:analytics` | Refresh analytics, YouTube deep analytics |
| `mcp:comments` | List, reply, post, moderate, delete comments |
| `mcp:autopilot` | Configure and monitor automated scheduling |
| `mcp:full` | All of the above |

## CLI Reference

These commands run directly in your terminal — no AI agent needed. Useful for scripts, CI/CD, and quick checks.

> After global install (`npm i -g @socialneuron/mcp-server`), use `socialneuron-mcp` directly.
> Otherwise, prefix with `npx @socialneuron/mcp-server`.

```bash
# Auth
socialneuron-mcp login [--device|--paste]
socialneuron-mcp logout              # also revokes the key that login or setup made

# Deterministic CLI (no LLM)
socialneuron-mcp sn publish --media-url <url> --caption <text> --platforms <list> --confirm
socialneuron-mcp sn status --job-id <id>
socialneuron-mcp sn posts --days 7 --platform youtube
socialneuron-mcp sn refresh-analytics
socialneuron-mcp sn preflight --check-urls
socialneuron-mcp sn oauth-health --json
socialneuron-mcp sn oauth-refresh --platforms instagram
socialneuron-mcp sn quality-check --caption "your text here"
socialneuron-mcp sn autopilot
socialneuron-mcp sn usage
socialneuron-mcp sn loop
socialneuron-mcp sn credits

# Agent-native CLI v2
socialneuron-mcp sn tools [--module ideation] [--scope mcp:write]  # List/filter available tools
socialneuron-mcp sn info                                            # Version, auth, credits, tool count
socialneuron-mcp sn plan list                                       # Content plans
socialneuron-mcp sn plan view --plan-id <id>
socialneuron-mcp sn plan approve --plan-id <id>
socialneuron-mcp sn preset list                                     # Platform presets (6 built-in)
socialneuron-mcp sn preset show --name <name>
socialneuron-mcp sn preset save --name <name> --platform <name> --max-length <n>
socialneuron-mcp sn preset delete --name <name>

# Interactive REPL
socialneuron-mcp repl

# Add --json to any command for machine-readable output
```

## Automation Flow (E2E Loop)

The full autonomous content loop using MCP tools:

1. `get_loop_summary` — assess project state (content count, scheduled posts, insights)
2. `plan_content_week` — generate a content plan based on insights and trends
3. `generate_video` / `generate_image` — create media assets from the plan
4. `check_status` — poll async jobs until assets are ready
5. `schedule_post` — distribute content to connected platforms
6. _(wait for analytics collection)_ — platform data is fetched automatically
7. `refresh_platform_analytics` — trigger a manual analytics refresh
8. `get_performance_insights` — read what worked and what didn't
9. Loop back to step 1 with new insights

Each iteration produces smarter content as performance data feeds back into the planning step.

## Security

- All API keys are hashed before storage — we never store plaintext keys
- Credentials stored in your OS keychain (macOS Keychain, Linux secret-tool) or environment variable
- SSRF protection on all URL parameters with DNS rebinding prevention
- Rate limiting per user with per-tool limits for expensive operations
- Agent loop detection prevents runaway automation
- Set `DO_NOT_TRACK=1` to disable anonymous usage telemetry

See [SECURITY.md](./SECURITY.md) for our vulnerability disclosure policy and credential safety details.

## Telemetry

This package collects operational usage metrics (tool name, duration, success/failure) to improve reliability. It does not send tool inputs, outputs, generated content, API keys, emails, or upstream error bodies. When a deployment configures `POSTHOG_PSEUDONYMIZATION_KEY`, the user identifier is HMAC-pseudonymized; otherwise an ephemeral per-process key prevents stable cross-session correlation.

**To disable**: Set `DO_NOT_TRACK=1` or `SOCIALNEURON_NO_TELEMETRY=1` in your environment.

No personal content, API keys, or request payloads are ever collected.

## Examples

See the [examples repo](https://github.com/socialneuron/examples) for prompt-driven workflow templates:

- Weekly content batch planning
- Cross-platform content repurposing
- Performance review and optimization loops
- Brand-aligned content generation
- Comment engagement automation

## Use Social Neuron in your assistant

This npm package is one of several ways to connect. The [Social Neuron organization page](https://github.com/socialneuron) keeps the current table for Grok Build, ChatGPT, Claude, Cursor and local MCP clients, with the status of each listing.

The Social Neuron plugin for Claude Code, Cursor, Codex and Grok Build lives in this repository at [`plugins/socialneuron/`](./plugins/socialneuron/). It uses the hosted server with browser sign-in and adds skills. Its connection is named `socialneuron`, the same name as this npm server, so set up one or the other in a host (see the plugin README). It is versioned separately from the npm package. Free MIT plugin; requires a Social Neuron account. Generation uses your account's credits.

## Links

- [Social Neuron](https://socialneuron.com)
- [For Developers](https://socialneuron.com/for-developers)
- [Documentation](https://docs.socialneuron.com/docs/getting-started)
- [Examples](https://github.com/socialneuron/examples)
- [Agent Protocol](https://socialneuron.com/system-prompt.txt)
- [Developer Settings](https://socialneuron.com/settings/developer)
- [Pricing](https://socialneuron.com/pricing)

## License

MIT - see [LICENSE](./LICENSE)
