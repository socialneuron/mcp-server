# Social Neuron

Version **4.1.1**

Start with a **60-second zero-credit First-Look**. Ask “What can we learn from my recent posts? Draft three alternatives in my brand's voice.” You get a readiness line, one observation, one uncertainty and three editable posts in chat. Each draft explains its evidence. No generation jobs, saves, refreshes or scheduling. If you ask for chat-only, no files or no tools, it skips all tools even with OAuth and uses only the brand facts you give in chat. With permitted reads and sample support, First-Look considers at most three stored posts. It cannot establish account-wide performance.

## Install

Install from the [public repository](https://github.com/socialneuron/mcp-server) in Grok Build after reviewing the source. `--trust` enables the connector and skills.

```sh
grok plugin install socialneuron/mcp-server#plugins/socialneuron --trust
```

- **Grok Bot desktop** — Open **Connect apps → Your plugins** and choose your existing Social Neuron account. If the plugin is missing, search **Connect apps** for Social Neuron. If it is unavailable, you can add a custom **Remote HTTPS** connector at `https://mcp.socialneuron.com/mcp` and complete browser OAuth. This connects tools only. Check for `sn-setup` separately before relying on packaged skills.
- **Grok Build** also supports installation via `/marketplace` once listed. Select `socialneuron` and press `i`.
- **Claude Code** 2.1.275 or later: `/plugin install socialneuron --marketplace socialneuron/mcp-server`. Then open `/mcp` to sign in.
- **Cursor** uses `.cursor-plugin/marketplace.json`.
- **Codex** loads `plugins/socialneuron/` through the host installer.

The free MIT plugin requires a Social Neuron account with MCP access. It connects to the hosted service. If you already run the separate local npm server, avoid duplicate connections named `socialneuron`.

## Sign in and choose a brand

Use your host's authenticate action. In Grok Build open `/mcps`, select `socialneuron` and press `i`. Review the browser consent screen. Your host manages OAuth credentials. For example, Grok Bot handles OAuth through its backend. Never paste keys, passwords or tokens into chat.

When reads are allowed, ask for `sn-setup` if installed. Otherwise ask the Bot to run `get_account_status` first. Choose one authorised brand by name or `project_id` in chat. Switching rechecks the profile and accounts and clears previous selections. A missing or mismatched project stops work. A verified brand with no connected accounts can still draft.

## Permissions by host

Claude Code and Codex reference `.mcp.json`. Claude Code requests only `mcp:read` from it. Codex does not read that setting. It requests the scopes the server asks for at sign-in, so its consent screen can show wider scopes. Grok Build uses `grok.mcp.json`, which names `mcp:read` in the list format that host reads. Grok Build 1.0.106 ignores that list unless a client ID is set, so its consent screen can ask for wider permissions. Check the consent screen before assuming read-only access.

Cursor’s `mcp.json` supplies only the URL. When a host such as Cursor, Grok Build or Grok Bot sends no explicit scope, the server may present its default OAuth consent challenge. Depending on server configuration, this can include `mcp:write`, `mcp:analytics`, `mcp:distribute` or wider scopes. Review the requested permissions and keep only those needed for the task. Never request full access or autopilot.

| Scope | Use when available |
|---|---|
| `mcp:read` | Profiles, accounts, credits, plans, posts and stored analytics |
| `mcp:write` | Save brand settings, drafts and plans or create media |
| `mcp:analytics` | Refresh analytics or use reports requiring this grant |
| `mcp:distribute` | Connect accounts or schedule, move and cancel confirmed posts |
| `mcp:comments` | Read and manage YouTube comments |

YouTube, TikTok, Instagram, X, Threads, Bluesky and Facebook are conditional targets. Check `get_account_status` and `search_tools` with `available_only: true` against the tools exposed by your host. Verify drafting, publishing and analytics separately for each account. Use general planning and approval for Threads, Bluesky and Facebook. X is text-only. Comment workflows cover YouTube only.

## Costs and approvals

Chat drafts use the available brand context without spending Social Neuron credits. Before each potentially paid call or retry, the assistant checks `get_credit_balance`, explains the estimate or unknown cost and asks for a separate yes. Single images support an optional `max_credits` ceiling. Refusal stops the call. A required cap stays in place. An uncapped retry requires a new explicit yes and must comply with server policy.

Text generation, adaptations, weekly plans, carousels, brand extraction and analytics refresh have no guaranteed ceiling here. One carousel can start several image jobs. Once jobs settle, the assistant reports returned cost or a measurable balance difference. Unchanged balances alone leave spend unknown. Supply your own video. This workflow excludes video, voiceover and music generation.

Before scheduling, moving or cancelling, review each post's platform, account, local time and zone, exact caption, media and settings. Confirm each item explicitly. One yes may cover all fully displayed posts only if you explicitly include them all. Edits require fresh review. Each comment action needs its own confirmation. If the server requires approval, the assistant shows the returned link once and stops. You approve in Social Neuron.

Missing or failed quality checks keep posts in draft. The default text threshold is 26/35. Generated media keeps its AI disclosure. See the [full rules](rules/socialneuron.mdc).

## Your data

Social Neuron processes the prompts, brand settings and media needed for your request. Sub-processors may include AI text and media providers and cloud storage providers. Connected social platforms receive content for approved distribution and provide account metrics. Social Neuron does not use your content to train its own AI models. Third-party AI providers may process your content under their own terms. Kie.ai does not offer a data processing agreement or a confirmed guarantee against using submitted data to improve its services. Review the privacy and data-use terms of your host and enabled providers before sharing content, and see our [Privacy Policy](https://socialneuron.com/privacy). Performance data personalizes suggestions for your own account.

The host contacts `https://mcp.socialneuron.com/mcp` and uses OAuth discovery, registration, authorisation, token exchange and revocation where supported. Sign-in and consent use Social Neuron. Media previews can include temporary links. Manage or disconnect access in your host.

## Included files

| Component | Count | Purpose |
|---|---:|---|
| Hosted MCP connection | 1 | Browser OAuth |
| Skills | 15 | Markdown workflows |
| Rule | 1 | `rules/socialneuron.mdc` |
| Agent | 1 | `agents/sn-analyst.md` summarises supplied evidence on supporting hosts |
| Logos | 2 | PNG and SVG |
| Hooks, commands and executable scripts | 0 | Instruction-only plugin |

On hosts that support subagents, route read-only evidence synthesis to `sn-analyst` unless the person asked for chat-only, no files or no tools, or declined sign-in. Supply only evidence already gathered for the confirmed brand.

| Skill | Use it to |
|---|---|
| `socialneuron` | Get a First-Look or choose a workflow |
| `sn-setup` | Check grants, switch brands and verify accounts |
| `sn-troubleshoot` | Recover access, analytics, approvals or stalled jobs |
| `sn-brands` | Review a profile or tune platform voice |
| `sn-research` | Build a cited evidence brief |
| `sn-campaign` | Turn a brand brief into five campaign angles |
| `sn-studio` | Draft or adapt copy and prepare media |
| `sn-plan` | Build a week or launch calendar |
| `sn-approve-publish` | Review exact posts and verify scheduling |
| `sn-tiktok` | Prepare your own video and choose visibility or inbox |
| `sn-instagram` | Prepare images and carousels |
| `sn-youtube` | Script Shorts and review channel comments |
| `sn-x` | Draft short text posts |
| `sn-routines` | Prepare recurring drafts for review |
| `sn-review-learn` | Compare results and design one experiment |

## Marketplace form

### What it does

Draft three posts in your brand voice and refine one in chat. A First-Look uses up to three stored posts or brand facts you supply. It uses no Social Neuron credits. The free plugin requires an account with MCP access for connected features. Optional generation uses credits. Publishing requires a connected account, permission and your approval.

### How to test it

Install in an empty Bot. Connect a synthetic brand by OAuth. Ask for a First-Look. Expect readiness, one supported observation, a gap and three platform-labelled drafts with reasons. Shorten draft 2 and decline saving. In a fresh chat ask “For Northwind Coffee, a roaster for home brewers, use stored performance for a First-Look. Chat only. No files.” Verify no tools or files and three brief-based drafts. Test Analytics Pulse and Calendar separately with synthetic data. Check for zero refreshes, charges or writes.

## Support and terms

[Support](https://socialneuron.com/contact) · [Privacy](https://socialneuron.com/privacy) · [Hosted service terms](https://socialneuron.com/terms) · [MIT licence](LICENSE) · [Release notes](CHANGELOG.md)
