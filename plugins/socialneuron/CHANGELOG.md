# Changelog

Plugin versions align with the repository package and all client manifests.

## 2.1.6 (unreleased plugin hygiene)

- Multi-client instructions for Claude Code, Cursor, Codex and Grok; one hosted `socialneuron` connection with browser authentication and `mcp:read` default access.
- Readiness starts with `get_account_status`; verified projects support first-brand setup even with no connected social accounts.
- Credit checks use `get_credit_balance`. Image `max_credits` is optional; recovery preserves any user-required ceiling and server policy.
- Approval-queue decisions require confirmation of each exact item; server approval refusals remain binding.
- Curated `anthropic-directory` connections use exposed tools and bundled guides, with draft fallbacks for unavailable capabilities.
- Platform coverage includes YouTube, TikTok, Instagram, X, Threads, Bluesky and Facebook, subject to tool, account and analytics availability. Default text quality is 26/35.
- Thirteen bundled skills; routines save drafts. No hooks, commands, agents or executable scripts.
- Free MIT plugin; hosted service access and generation depend on account capabilities and credits. See https://socialneuron.com/for-developers.
