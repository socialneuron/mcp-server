# Changelog

All notable changes to `@socialneuron/mcp-server` will be documented in this file.

## 4.2.0 - 2027-01-01

### Added

- Studio MCP Apps suite (`apps/studio`) with calendar, results, generation progress, and picture views, shared host bridge utilities, and versioned `v1`/`v2` bundles for Content Calendar and Analytics Pulse (preserving embedded `THIRD-PARTY-LICENSES.txt` notices).
- Opt-in server flags for Studio views (`MCP_STUDIO_VIEWS_ENABLED`), versioned Studio URIs (`MCP_STUDIO_VERSIONED_RESOURCES_ENABLED`), Pulse metric coverage (`MCP_STUDIO_PULSE_COVERAGE_ENABLED`), Calendar/Pulse V2 read-only proposal mode (`MCP_CALENDAR_PULSE_V2_ENABLED`), fail-closed hosted UI domain enforcement (`MCP_APPS_RELEASE_MODE`), and OpenAI onboarding V2 instructions (`MCP_OPENAI_ONBOARDING_V2_ENABLED`).
- Structured `task_intent`, `use_when`, and `avoid_when` selection guidance across the catalog with intent-aware clause, abstention, and focus ranking in `search_tools`, plus `securitySchemes` metadata on the `openai-review` tool profile.
- Shared `media-quote-options` capability validator enforcing model-specific resolution, aspect-ratio, keyframe, reference-image, and audio contracts before dispatch across `generate_video`, `generate_image`, and `create_carousel`.
- Song rights notice export (`SONG_RIGHTS_NOTE`) surfaced by `execute_recipe` previews whenever a recipe includes a `generate_music` step.
- Five Studio UI test suites running under `happy-dom` (164 tests) with zero new dependencies.

### Changed

- Hardened `fetch_analytics`, `refresh_platform_analytics`, `generate_performance_digest`, `suggest_next_content`, and `check_pipeline_readiness` for strict receipt validation, `x`/`twitter` alias deduplication, separate saves counters, explicit unknown-vs-zero reporting, and 30-day insight freshness.
- Parallelized `get_account_status` reads and filtered revoked/superseded inactive rows when an active connection exists on the same platform (returning `Everything is ready.` on `anthropic-directory` when ready).
- Required human evidence review for unverified measurable claims and guarantees across title and caption in `quality_check` and `quality_check_plan` (`evaluateDraftQuality`).
- Enforced project-bound readback on `save_brand_profile`, blank-topic and unsupported-platform rejection on `create_carousel` / `generate_carousel` before dispatch, and structured polling/error guidance on `check_status`.
- Trimmed compact tool descriptions and broad `search_tools` summary output while keeping schema fields, defaults, constraints, enums, and annotations intact.

### Fixed

- Preserved Content Calendar `v1` interactive hardening and fail-closed `hidingRefused` redaction on Calendar and Pulse views.
- Fixed `apps/studio` keyboard focus restoration selectors for cross-DOM compatibility (`:not(:disabled)`).

## 4.1.1 - 2027-01-01

> Note: `4.1.0` was tagged on GitHub without publishing to npm because a hardcoded `2027-01-01T00:00:00Z` fixture in `token-verifier.test.ts` expired at UTC midnight. `4.1.1` is the first npm release carrying the `4.1.0` model additions together with the fixes and changes below.

### Fixed

- Bounded in-memory rate-limiter buckets with LRU eviction and head-of-line rotation so idle buckets evict cleanly even behind retained active limiters.
- Filtered `search_tools` candidates by visibility, module, scope, and `available_only` before ranking and capping, ranked exact tool names above substring matches, and routed bare capability questions within eligible candidates.
- Gated the `search_tools` recovery hint in `scopeDeniedResult` on the caller having the `search_tools` scope.
- Returned empty OAuth scopes for `SCOPE_EXEMPT_TOOLS` in `buildToolSecuritySchemes` and stopped passing ignored `securitySchemes` into `tool.update()` inside `applyAnnotations`.
- Updated `check_status` invalid `job_id` and missing-job responses to return structured `toolError` payloads (`validation_error` / `not_found`, HTTP `400` / `404` on REST) without echoing raw `job_id` or suggesting blind re-generation.
- Tightened async-media polling guidance in server instructions to poll `check_status` only for a returned job ID.
- Replaced hardcoded `2027-*` `expiresAt` test fixtures in `token-verifier.test.ts` with relative future ISO timestamps.

### Changed

- Returned compact JSON from `search_tools` (`detail: "full"`) and `socialneuron://docs/capabilities`.
- Added `music` models from `MUSIC_CREDIT_ESTIMATES` to `socialneuron://docs/capabilities`.

## 4.1.0 - 2026-12-31

### Added

- Support for new video and image models (`muse-2`, `seedance-2.6`, `seedance-2.6-flash`, `grok-imagine-1.5`, `minimax-h3`, `wan-3.0`, `kling-4-flash`, `veo3-lite`, `muse-image-2`, `seedream-5.5`, and `nano-banana-3`), bringing the exposed catalog to 19 video models and 11 image models and retiring `veo3-fast` and `veo3-quality`.
- Video capability discovery in `get_generation_options` (`modality: "video"`) returning per-model duration ranges, supported resolutions (including `768p`), audio modes (including `reference_only`), keyframe support, reference-image limits, and default credit estimates, with matching SDK discovery types.

### Changed

- Updated dynamic credit estimation (`defaultVideoDuration` returns `8s` for `veo3-lite` and `5s` for other video models) and expanded `generate_video` integer duration validation to `1s`–`30s` with explicit `model` selection.
- Updated `generate_carousel` image model options (adding `muse-image-2`, `seedream-5.5`, and `nano-banana-3`, replacing `midjourney`) and mapped `seedream-5.5` `4:5` artwork requests to `3:4` while preserving the `4:5` deck canvas.
- Clarified `image_url` frame-anchor vs visual-reference behavior and completed video reference-image limits for `seedance-2`, `seedance-2-fast`, `gemini-omni-video`, and `veo3-lite`.

### Fixed

- Rejected `end_frame_url` without `image_url`, `end_frame_url` on models without start-to-end keyframe support, and explicit `enable_audio: true` on audio-off models (`grok-imagine`, `wan-2.6`, `hailuo-02-standard`, `seedance-1.5-pro`) or `kling-4-flash` without `reference_image_urls` before upstream dispatch.
- Rejected fractional durations in `generate_video`.

## 4.0.6 - 2026-12-31

### Fixed

- `logout` now revokes the key that `login` or `setup` made, and signing in again revokes the key from the previous sign-in on the same machine. Before, those keys stayed active until they expired. A key you pasted, or a different key set in the environment, is not revoked; `logout` says where to do it. Keys saved by an earlier version are not revoked either: revoke them on the Developers page.
- `logout` clears the stored key when the server cannot be reached, and says that the key is still active.

### Added

- `logout --json` includes `key_revoked`.

## 4.0.5 - 2026-12-31

### Fixed

- Server instructions, plugin rules and all 15 plugin skills: chat-only, no-files and no-tools handling now applies only when the person asks for it. The 4.0.4 wording could be read as "no attached files means no tools".
- Plugin README: clarify that Social Neuron does not use your content to train its own AI models, disclose third-party provider terms including Kie.ai, and qualify subagent delegation with the chat-only exception.

## 4.0.4 - 2026-12-28

### Fixed

- Plugin and server instructions: honor chat-only, no-files and no-tools requests across all 15 plugin skills and server instructions — skip tool calls even when OAuth is active.
- Analytics: add bounded First-Look sample mode so onboarding summaries read a capped slice of recent posts without unsolicited refreshes or jobs.
- Plugin and marketplace manifests: update README data-use guidance and align publisher legal name to Cosmocodex Ltd.
- CLI guides and examples: align documented commands, required YouTube `--title`, required environment variables, and OAuth refresh ordering with the CLI, with contract tests.

## 4.0.3 - 2026-12-27

### Fixed

- Content Calendar app: an open draft or a pending move stays with the project it was started in. If the project, week or access changes, the calendar closes the draft instead of sending it to the newly opened project. A second click no longer sends the same request twice.
- Content Calendar app: the result of a move, including an error, is still shown if the calendar refreshes while the move is running.
- SDK preview: `plans.get`, `update`, `schedule` and `submitForApproval` accept a `project_id`, which accounts with more than one project need.
- The REST, SDK and CLI examples and guides use routes, commands and arguments that exist.

## 4.0.2 - 2026-12-23

### Changed

- The CLI and the local (stdio) server read their connection settings from the `SOCIALNEURON_` names. `SUPABASE_URL` is no longer used there, and a notice says so if it is set. If you set it on purpose, set `SOCIALNEURON_SUPABASE_URL` instead. Other `SUPABASE_` names count only when `SOCIALNEURON_SUPABASE_URL` points to your own server. The self-hosted HTTP server reads the same names as before.
- `SOCIALNEURON_SUPABASE_URL` must be an `https://` address. `http://` is accepted for localhost, although `health` still reports it as a problem.
- In the CLI and the local server, sign-in and calls to the tool gateway no longer follow redirects.

## 4.0.1 - 2026-12-23

### Fixed

- The plugin loads the Social Neuron server in Claude Code and in Grok Build, each from a file in the form that host reads.
- The plugin and example prompts no longer suggest carousels for TikTok or LinkedIn. Multi-image carousels can only be scheduled to Instagram.

### Maintenance

- Updated runtime, development, MCP App and local renderer dependencies. `npm audit` reports no known vulnerabilities in any lockfile.
- The CI, secret-scan and live-metadata workflows run with a read-only repository token.

## 4.0.0 - 2026-12-23

### Breaking Changes

- Self-hosted HTTP monitoring now needs a separate install of `@sentry/node@^11.12.0` when `SENTRY_DSN` is set and telemetry is enabled. The CLI and stdio installation no longer include the SDK.
- `POST /mcp` accepts one JSON-RPC message per request, sent as `application/json`. A batch array, or a body that was not parsed as a single JSON object, returns HTTP 400 with code `-32600`.
- `setup` no longer edits client configuration on Windows, or a `.mcp.json` in the current directory. On macOS and Linux it updates only known client files in your home directory. Add the server to other clients by hand.
- `setup` stops without saving credentials if sign-in verification fails.

### Changed

- Credential storage uses only the system copies of `security` (macOS) and `secret-tool` (Linux) in `/usr/bin`. Linux systems that install `secret-tool` elsewhere use the file fallback, so log in again after upgrading.
- `login` no longer shows a pasted API key in the terminal.
- The local demo renderer and its dependencies moved to a private developer package. Cloud rendering and template discovery remain in the server.

### Fixed

- Project insights keep the requested 1 to 90 day window, and failed media jobs return a clear receipt.

### Maintenance

- Updated runtime, development and MCP App dependencies.

## 3.0.0 - 2026-12-04

### Breaking Changes

- Dropped Node.js 20 support (Node 20 reached end-of-life); declared engine floors are now `>=22.23.5 <23 || >=24.22.1 <25 || >=26.12.1`.

### Added

- Separated `src/tools/music.ts` module (`generate_music`) with updated rate-limit and tool-catalog integration.
- Upload session workflow (`request_upload_session`, `create_upload_url`, `complete_upload_session`, `wait_for_upload`) and `upload-session` interactive MCP App (hidden behind `HIDDEN_FAILING_TOOLS` until backend activation).
- Media preview interactive MCP App (`apps/media-preview`) gated by `MCP_MEDIA_PREVIEW_APP_ENABLED=true`.
- Account status readiness tool (`get_account_status`, scope-exempt) and `get_niche_inspiration` ideation alias; `preview_skill` workflow preview tool.
- HTTP/REST hardening: `idempotency_key` replay protection (`src/lib/idempotency.ts`), machine-readable `agent-error` JSON envelopes including `/v1` 404 responses, frame-aware SSE keepalive, RFC 9207 `iss` authorization response middleware, `ToolProfile` request routing, and post-hoc `outputSchema` wiring (`src/lib/tool-output-schemas.ts`).

### Fixed

- Fail closed with project-list `validation_error` guidance when multi-project resolution is ambiguous across read/write tools.
- Generalized `scripts/verify-dependency-contracts.mjs` to enforce full-version Node engine compatibility across all direct production dependencies.
- Normalized brand color hex codes into color words (`src/lib/hexColorWords.ts`) for carousel prompts and improved `get_media_url` fallback reporting when async jobs are still rendering or failed.

## 2.1.6 - 2026-11-07

### Fixed

- `npx -y @socialneuron/mcp-server` now runs. The package had no bin matching its own name, so npx stopped with "could not determine executable to run". Added the `mcp-server` bin; the `socialneuron-mcp` and `sn` bins are unchanged.

## 2.1.5 - 2026-11-04

### Added

- `generate_music` tool: start an async Suno music job (`suno-v3.5` to `suno-v5`, 30-90 credits) from a description, with optional style tags and instrumental mode; poll with `check_status` and sign the stored mp3 with `get_media_url`. Custom lyrics fail closed before generation until backend support is implemented.
- `get_generation_options` (read-only, `mcp:read`): current image model IDs and per-image credit estimates. No charge or price reservation; fails closed when pricing is unavailable.
- `generate_video`: `seedance-2.5` model (4–30 s single shot, native audio by default; reference price 504 credits for 8 s/720p, provisional).
- `generate_video`: `resolution` (`480p`/`720p`/`1080p`) and `reference_image_urls` (Seedance 2.5 only, up to 30 https URLs, mutually exclusive with `image_url`/`end_frame_url`). Prompt limit raised to 30,000 characters.
- `generate_image`: optional `max_credits` per-request ceiling. Capped calls fail closed unless `MCP_IMAGE_CREDIT_LIMIT_ENABLED=true`.
- SDK: `seedance-2.5` in `VideoModel`, the new video/image params, and `sn.account.generationOptions()`.
- `GET /robots.txt`: public crawler discovery policy allowing machine-readable discovery paths (`/v1/openapi.json`, `/v1/tools`, `/.well-known/`, `/health`, `/ready`) while disallowing authenticated execution and OAuth endpoints.

### Changed

- `generate_video` budget precheck now estimates the dispatched request (model, duration, resolution, audio) instead of a fixed per-model reference cost.
- Video input scanning allows up to 256,000 serialized characters to accommodate JSON escaping and reference URLs while retaining all safety checks and the 30,000-character prompt limit.
- Public package metadata and Cursor plugin manifest aligned to 93 public stdio MCP tools and canonical documentation URL (`https://docs.socialneuron.com/docs/getting-started`).

## 2.1.4 - 2026-11-04

### Fixed

- Inspect URL-contained sensitive data before tool execution and before returning results.
- Preserve R2 download links issued through the authenticated media-signing flow using per-result verification.
- Withhold unsafe output with nonretryable guidance and inspect raw text before normalization.
- Detect URL boundaries in decoded JSON fields so multiline responses can be redacted safely.

## 2.1.3 - 2026-10-31

### Fixed

- Use Supabase publishable keys for public MCP authentication requests.
- Report local configuration errors without trusting remote responses to classify them.

## 2.1.2 - 2026-10-11

### Fixed

- Return consistent messages when content approval fails.
- Validate local media inputs before upload.
- Preserve bundled dependency license text in both MCP Apps.

### Maintenance

- Include reviewed dependency updates and SDK request validation.

## 2.1.1 - 2026-10-05

### Fixed

- Validate each declared Node runtime floor and pin the matching Node20-compatible Supabase cohort.
- Correct upload guidance to use the existing Assets screen for large user files.
- Separate the npm package's 91-tool contract from the hosted service's reviewed version 3.0.0 and 92 public tools. Live checks validate exact tool names and versions for the hosted target.
- Refresh the Cursor manifest and clarify the trial's permitted scopes.
- Replace Calendar upgrade/pricing prompts with neutral guidance about required access scopes.

### Maintenance

- Include reviewed dependency/security updates for the MCP SDK, Hono, IP parsing, Zod, Sentry, keyring, Remotion, build tools and both MCP App Views.
- Register MCP Apps through the native server SDK, preserving tool/resource metadata and App behavior.
- Keep Node20 support, defer Vitest5, settle pending auth-test imports, and tolerate npm release propagation without republishing.
- Retire obsolete release-tag cooldown bypasses; every release retains the 14-day dependency cooldown.


## 2.1.0 - 2026-09-22

### Added

- Connected-account responses preserve supported bridge/native rail metadata and
  explain optional native upgrades without disconnecting the working bridge.
- TikTok inbox video requests can explicitly acknowledge that the end user will
  enable TikTok's native AI-generated-content label; schedule receipts now retain
  the disclosure decision and render delegated, native-covered, appended, and
  ordinary not-appended outcomes distinctly.

### Fixed

- Included the already-merged public-base Hono #486 dependency fix; its existing
  resolution is unchanged.

## 2.0.2 - 2026-09-06

### Fixed

- **Credit quotes match what you are actually charged.** `get_credit_balance`'s description and the `socialneuron://docs/capabilities` and `socialneuron://docs/getting-started` resources quoted image generation at 2-10 credits and video generation at 15-80. The real spans across the models these tools admit are 15-50 for images and 30-1000 for video (dynamic video models can run higher still, scaling with duration, audio, and resolution), so an agent budgeting from those numbers could under-reserve by up to 5x on images and 12x on video. Every quoted range is now derived at load time from the same estimate tables `generate_image` and `generate_video` budget-check each call against, and a regression test asserts the quoted values, plus that those tables cover exactly the models the tool schemas admit. `generate_image`'s own quote was already correct and is unchanged.

### Changed

- The image credit estimate table is defined once and shared by the image, carousel, credit-balance, and documentation-resource surfaces instead of being hand-copied into each.
- The public metadata contract gate carries the retired quote strings on its forbidden list, so they cannot return anywhere in source, docs, or server metadata.


## 2.0.1 - 2026-07-27

Published as 2.0.1: a v2.0.0 tag was cut during release preparation but never published to npm; the tag is retained and 2.0.1 is the first published 2.x release.

### Security

- **Session admission: global-capacity reclamation is tenant-scoped.** Pressure on the global session pool can no longer evict another user's idle MCP session; when the requester has no reclaimable session of their own, admission fails closed (HTTP 429) instead.
- **Unrelayed 4xx bodies are no longer logged raw.** When a backend 4xx body cannot be safely relayed to the client, the server log now records a SHA-256 fingerprint and byte count for correlation instead of the payload's first 300 bytes (which could contain provider internals, signed URLs, or tokens).
- **`execute_recipe` pre-flights the distribution scope.** Recipes carrying a distribution step (publishing or webhook egress) refuse with a clean, actionable error when the session lacks `mcp:distribute`; the backend independently re-validates recipe effects and scopes at execution time and remains the enforcement point.

### Changed

- The package and repository now contain only the advertised public tool surface. Internal-only operations (which were never discoverable, never REST-servable, and required a non-customer scope) are no longer shipped. Public tool count is unchanged.
- The public metadata contract gate now scans all of `src/` (in addition to README, docs, and server metadata) for retired claims and internal identifiers, so a regression anywhere in source fails CI, not just in docs.
- **Published npm bundles are minified** (~40% smaller). Dev/watch builds remain unminified with sourcemaps.
- All GitHub Actions workflows pin actions to full commit SHAs.

### Security

- **Prompt-injection scanner: closed a homoglyph bypass.** `normalize()` applies NFKC, which does not fold Cyrillic/Greek confusables, so an instruction phrase spelled with Cyrillic `о` (U+043E) passed both the raw and normalized scans and reached the model verbatim. Detection now also runs over a confusable-folded skeleton. Folding is detection-only — `sanitized_text` is unchanged, so legitimate non-Latin content is not corrupted.
- **Prompt-injection scanner: the canonical payload matched no pattern at all.** `ignore (?:all|previous|prior) instructions` never matched "ignore all previous instructions" in any script. Three instruction phrases broadened.
- **Output secret redaction no longer fails open.** AWS `AKIA`, Google `AIza`, Slack `xoxp`/`xapp`, `sno_` connector tokens, opaque `Bearer` values and PEM private-key blocks were all passing through unredacted; only `snk_`-style keys were covered.
- OAuth authorization-code and refresh exchanges use short-lived, resource-bound connector tokens with exact protected-resource matching, canonical public scopes, PKCE, refresh rotation, replay-family revocation, and connector-session revocation.
- Distribution-capable recipes and other consequential operations require explicit confirmation, executable approval boundaries, and the corresponding public MCP scope.
- Hosted discovery carries MCP safety annotations, OAuth security schemes, and MCP App metadata for Claude, Codex, REST, CLI, and SDK clients.

### Breaking changes

- Consequential MCP tools require `confirm: true`; `execute_recipe` also requires an explicit `project_id` and server-verified effect scopes.
- `@socialneuron/sdk` 0.2.0 mirrors the stricter confirmation and REST/MCP contracts.

### Fixed

- Numeric MCP outputs remain numeric while Luhn-valid card data is redacted consistently across scanner runtimes.
- The committed tool manifest is verified before builds and cannot be silently regenerated by CI.

### Added

- **Five project-scoped lifecycle tools.** `cancel_async_job`, `cancel_scheduled_post`, `delete_carousel`, `delete_content_plan`, and `delete_autopilot_config` require explicit confirmation, carry destructive annotations, and are exposed consistently through MCP, REST/OpenAPI, CLI discovery, and typed SDK helpers.
- **Analytics Pulse and corrected Content Calendar MCP Apps.** Both use scoped backing tools and conversational fallbacks; Calendar quick-create uses a stable idempotency key and rescheduling uses an optimistic concurrency precondition.
- **Structured async-job billing.** Status and carousel responses expose server-derived reserved, charged, and refunded amounts plus `billing_status` and a stable failure reason.

### Security

- Failed-job refunds now require explicit debit authority, inspect returned ledger errors, and report `refund_pending` rather than inventing success. Provider/database error strings are removed from public polling responses.
- Hardened OAuth resource binding, CLI credential-file access, SDK endpoint validation, output scanning, strict base64 handling, publishing provenance/idempotency, and model-visible tool metadata sealing.
- Added CodeQL, npm OIDC-only publication, and an exact-tag dependency cooldown exception for this audited release.

### Changed

- Public transport count is 91 tools (105 sealed surfaces including internal, local-only, hidden-count, and App entries).
- Analytics keeps the newest cumulative snapshot for each `(post_id, platform)` pair before aggregation.
- The release workflow creates a matching formal GitHub release after npm succeeds and verifies npm/GitHub latest-version consistency.

## [1.8.1] - 2026-07-14

### Fixed

- **`create_storyboard` empty responses.** The tool now accepts the AI service's canonical `text` response field as well as the legacy `content` field, and reports a real tool error when neither contains a storyboard.
- **Project isolation across the creative workflow.** `generate_image`, `create_storyboard`, `generate_voiceover`, and `render_hyperframes` now accept `project_id`. Analytics refresh, analytics reads, performance insights, and best-time recommendations are also project-scoped and default to the active project context.
- **Autopilot run visibility.** `get_autopilot_status` now returns recent runs supplied by the backend instead of replacing them with an empty array.
- **HyperFrames capability copy.** Removed the obsolete Phase-2/runtime-not-installed warning now that live HyperFrames renders complete successfully, and corrected image/storyboard/voiceover credit descriptions to match the client budget checks.

## [1.8.0] - 2026-07-14

### Changed

- **`generate_video` model menu refreshed.** Added currently supported video capabilities and removed providers with announced API shutdowns. Live discovery describes the accepted enum without publishing internal routing or provider-economics guidance.
- **`enable_audio` uses safer model-specific defaults.** Agents are directed to confirm sufficient balance before generation.
- **Video pricing corrected server-side.** Client budget checks remain aligned with the hosted service.

### Added

- **`generate_video` accepts `project_id`** so videos land in the right workspace/brand on multi-project accounts (brand context auto-injects from the project's brand profile).
- **Stable `check_status` JSON shape** (`lib/checkStatusShape.ts`): canonical snake_case fields (`job_id`, `status`, `progress`, `result_url`, `r2_key`, `all_urls`, `error`, `credits_cost`, `created_at`, `completed_at`) are ALWAYS present regardless of which poll branch serves the response, with legacy camelCase aliases (`jobId`, `resultUrl`, `credits`, `createdAt`, …) also always populated. Previously the field names differed depending on whether the poll caught a job mid-render or after completion.

### Fixed

- **Completed-video download handoff.** `get_media_url` now accepts the exact `r2://...` key returned by `check_status`, normalizing the storage marker before signing. Previously a successfully generated video could appear unusable because the direct handoff returned HTTP 403 unless the caller stripped the prefix itself.
- **False `PROJECT_SCOPE_MISMATCH` (403) on project-scoped API keys** for tools that take no `project_id` argument (e.g. `get_credit_balance`). The client previously guessed a default project from "most recently created", which can disagree with the key's real scope on multi-project accounts. The key's own server-resolved project scope is now carried per-request (stdio and HTTP modes) and always wins over the guess. Fixes the same class of failure across every project-scoped tool that relied on the default-project lookup.

## [1.7.18] - 2026-07-06

### Added

- **REST API is real.** `POST /v1/tools/{name}`, `GET /v1/tools`, and `GET /v1/openapi.json` are now served (previously documented but 404). The REST surface is a faithful projection of the MCP engine — same auth, scopes, rate limits, credit pool, and tool handlers — not a second implementation.
- **Generated OpenAPI 3.1 spec** at `/v1/openapi.json` (unauthenticated), built from the tool catalog + the same input schemas `tools/list` serves, so it can never drift from the tools. Import into Postman/Swagger or generate a client.
- **`sn call <tool> [--json|--arg]`** — CLI tool invoker that mirrors the same projection, resolving the caller's scopes from their key. Four surfaces (MCP · REST · SDK · CLI), one catalog.

### Fixed

- Scrubbed an internal codename from `schedule_post`'s param descriptions (exposed via the new unauthenticated OpenAPI). Added a regression guard.
- Tightened `schedule_post` account selection so platform account IDs are validated against the requested `project_id`, platform, and usable connection status before a post is scheduled. `list_connected_accounts`, `start_platform_connection`, and `wait_for_connection` now carry project context so agents can distinguish one connected brand from another.
- Hid internal loop-observability tools from public HTTP discovery, server-card, OpenAPI, REST, and `search_tools`, while keeping them registered for internal automation.
- Removed private lineage fields from public `schedule_post` discovery/OpenAPI schemas while preserving runtime compatibility for internal callers.

### Changed

- `docs/rest-api.md` updated to the real response shape (MCP result on success, `error_type` on error) and re-links the live OpenAPI spec.
- PR CI now enforces the dependency cooldown gate with `SN_DEP_AGE_ENFORCE=true` when package manifests, lockfiles, SDK package files, content-calendar package files, or the release workflow change.

## [1.7.16] - 2026-07-06

### Fixed

- **Structured tool errors (audit #188).** New `toolError()` helper attaches a machine-readable `error_type` (`policy_block` / `validation_error` / `permission_denied` / `billing_error` / `rate_limited` / `not_found` / `upstream_error` / `server_error`) in `structuredContent`, mirrored to the text block — matching the 2025-11-25 spec convention (SEP-1303) so clients can programmatically distinguish a policy block from a validation, permission, or billing error. Input-safety blocks and scope denials are the first adopters.
- **Rate-limit category bug.** `getRateLimiter` resolved its config from the full `category:key` bucket string, so every per-user/per-tool call silently fell back to the loose 60/min `read` bucket — the intended `posting` (30/min) and `screenshot` (10/min) limits never applied. Config now resolves from the bare category; added `generation` (15/min) and `upload` (20/min) categories.
- **Capabilities pricing table drift.** The `socialneuron://docs/capabilities` resource showed the Free tier at 100 credits (canonical monthly allocation is 50; 100 is the spending cap) and omitted the 14-day Trial tier. Corrected.

### Changed

- Removed unused `cors` and `express-rate-limit` dependencies.

## [1.7.15] - 2026-07-06

### Changed

- **Public tool surface tightened.** Internal service tools used by Social Neuron's own automation are still registered and scope-gated at runtime, but are no longer advertised on the hosted server card, HTTP discovery, `search_tools`, knowledge documents, or the CLI tool listing.
- **Tool descriptions cleaned up.** Internal project references and implementation jargon removed from tool descriptions across the catalog.
- **`run_content_pipeline` scheduling guard restored.** Scheduling again requires `schedule_confirmed=true` after explicit user approval, cannot run with the quality stage skipped, caps generated posts to the requested plan size, drops posts targeting unrequested platforms, and counts scheduled posts against the credit budget. (This hardening was unintentionally dropped in the 1.7.14 source sync.)
- **Metadata contract unified + CI-guarded.** `server.json` version/pricing/tool-count now match `package.json` and the canonical pricing (MCP requires Pro $49/mo or higher; free tier is 50 credits/mo with no MCP access). Added `mcpName` for MCP Registry ownership verification. New `npm run verify:metadata` gate (wired into CI and release) blocks stale counts, stale pricing, internal codenames, and dead endpoint links from re-entering the public surface.
- **Docs corrected.** REST API docs (tool count, response `version` example, plan limits), troubleshooting boot log line (95/95), integration methods (stdio vs hosted tool split), and auth docs (plan-scope matrix; removed internal implementation notes). Removed links to the not-yet-deployed `/v1/openapi.json` endpoint.
- **SDK release path hardened.** `packages/sdk` now ships a `package-lock.json`, the SDK release workflow uses `npm ci --ignore-scripts`, and Dependabot watches `/packages/sdk` and `/apps/content-calendar`.

## [1.7.12–1.7.14] - 2026-06/07

Released without changelog entries (see git history): OAuth connector flow + DCR, MCP Apps content calendar, trial-key scopes and post-trial degrade, funnel instrumentation, 96-tool catalog sync, dependency cooldown pins.

## [1.7.11] - 2026-05-15

### Changed

- **Tier listing aligned to Phase 4b canonical pricing.** The `socialneuron://docs/capabilities` resource now exposes the live tier prices: Free $0/mo · Starter $19/mo · Pro $49/mo · Team $99/mo · Agency $249/mo. Versions 1.7.7 → 1.7.10 shipped the stale pre-Phase-4b values ($29/$79/$199 and no Agency tier) to every connected MCP client, including Claude Code / Claude Desktop / Cursor. Upgrading to 1.7.11 closes that gap.
- **MCP access matrix corrected.** Free and Starter are now `mcp_access: 'None'` (string, not boolean), matching the canonical contract that MCP read+analytics starts at Pro and full MCP starts at Team. Previous bundle inconsistently used `false` (boolean) for free/starter and strings for the paid tiers.
- **Agency tier added** with full MCP + REST API + 20 keys + multi-brand autopilot.

### Source

Anchored by an internal pricing-consistency review; this release ships the corresponding MCP-protocol-level fix.

## [1.7.6] - 2026-04-22

### Changed

- `MCP_VERSION` bumped to `1.7.6`.
- **`/.well-known/mcp/server-card.json` auto-derived from `TOOL_CATALOG`**: previously hardcoded to 16 tools; now reflects the live catalog (75 tools) so Smithery / marketplace discovery stays in sync with the source of truth.

### Internal

- Deduped the redundant `require('./lib/tool-catalog.js')` in the unauthenticated `tools/list` handler (single import per request).

## [1.7.5] - 2026-04-22

### Added

- **`upload_media` base64 path**: new optional `file_data` + `file_name` params let Claude Desktop, Claude Web, and other remote agents upload bytes directly without a filesystem path. Content-type is validated against an allowlist, base64 charset is checked, and decoded size is capped at 10MB before the Edge Function call. `file_name` is `basename()`-sanitized.
- **`schedule_post` auto-rehost**: any `media_url` / `media_urls` / `job_id` result URL that is not already R2-signed is automatically persisted into R2 via `upload-to-r2` before posting. Keeps scheduled posts alive past ephemeral-URL expiry (Replicate, OpenAI, DALL-E, kie.ai) and feeds byte-upload platforms (X, LinkedIn, YouTube, Bluesky). New optional `auto_rehost` parameter (default: true) opts out.

### Security

- **SSRF guard on caller URLs**: every URL passed to auto-rehost is validated by `quickSSRFCheck` — rejects localhost, RFC1918 private ranges, link-local, cloud metadata endpoints (AWS/GCP/Azure), embedded credentials, and non-HTTP(S) protocols.
- **Hono patched**: `hono` override bumped 4.12.12 → 4.12.14 to resolve GHSA-458j-xx4x-4375 (JSX attribute HTML injection, moderate).

### Changed

- Tool descriptions updated on `upload_media` (routing guide for path vs. base64 vs. URL) and `schedule_post.media_url` (explicit ephemeral-URL safety note).

## [1.7.0] - 2026-04-03

### Added

- **`/config` endpoint**: Returns server configuration (tools count, version, capabilities) without authentication
- **Rate limit exemptions**: `/config`, `/health`, and `/.well-known/` paths bypass rate limiting
- **All tools migrated to gateway**: 13 tool files moved from `getSupabaseClient()` to `callEdgeFunction('mcp-data', ...)` — tools now work in cloud mode (API key users)
- **REST API layer**: Universal tool proxy (`POST /v1/tools/:name`), 15 convenience endpoints, OpenAPI 3.1 spec
- **64 tools** (was 52): distribution, media, and configuration tools added
- **mcp-data gateway**: 17 new actions added for cloud-mode tool execution

### Fixed

- **Smithery OAuth**: `/register` now allows all HTTPS redirect URIs per MCP spec (was Claude-only)
- **Zod 4 compatibility**: Upgraded zod 3→4 for SDK v1.27 compatibility
- **Express middleware**: Added express-rate-limit + cors as direct dependencies

### Security

- 50kb body limit on all endpoints
- `sanitizeError` on /mcp catch path
- Email removed from auth chain
- Generation rate limit 20/min

### Internal

- 64 tools, 900+ tests, ~375KB build
- OpenAPI 3.1 spec auto-generated from tool schemas

## [1.3.0] - 2026-03-13

### Added

- **Tool discovery**: `sn tools` command lists all 52 MCP tools, filterable by `--module` and `--scope`
- **Introspection**: `sn info` shows version, tool count, auth status, and credit balance (works offline)
- **Content plan CLI**: `sn plan list|view|approve` wrappers for content plan management
- **Presets**: `sn preset list|show|save|delete` with 6 built-in platform presets (instagram-reel, tiktok, youtube-short, etc.)
- **Interactive REPL**: `socialneuron-mcp repl` with tab completion and persistent auth
- **Progressive disclosure**: New `search_tools` MCP tool reduces agent token usage from 55K to ~500 tokens
- **Unified JSON envelope**: All CLI JSON output includes `schema_version: "1"`, `ok`, `command`, typed errors with `errorType` + `retryable` + `hint`
- **`--json` everywhere**: `--version --json`, `--help --json` now return structured JSON

### Fixed

- Error handler (`withSnErrorHandling`) now wraps all dispatcher handler calls — consistent error formatting
- Flag validation runs before auth — missing flags show VALIDATION error, not AUTH error
- Deduplicated platform normalization in publish handler
- `schema_version: "1"` added to whoami, health, logout JSON output

### Internal

- 52 tools (was 51), 759 tests (was 698), 374.7KB build
- New files: tool-catalog.ts, discovery.ts (CLI + MCP), planning.ts, presets.ts, repl.ts
- CLI E2E test suite (23 tests), MCP E2E test suite (13 tests)

## [1.2.1] - 2026-03-11

### Fixed

- **README**: Removed phantom "MCP API $19/mo" plan — pricing now matches actual tiers (Trial/Starter/Pro/Team)
- **README**: Rewrote scopes section with tool-to-scope mapping
- **README**: Security section now shows trust signals instead of implementation internals
- **README**: Added telemetry section with opt-out instructions (`DO_NOT_TRACK=1`)
- **README**: Added MCP vs CLI distinction, npx usage note, fixed tool count to 51
- **Device auth**: Removed decorative PKCE from device code flow (code_challenge was sent but never verified on exchange)
- **Logout**: Message now honestly says "removed from this device" with link to server-side revocation
- **LICENSE**: Added trade name "(trading as Social Neuron)" to copyright holder
- **SECURITY.md**: Removed phantom 1.1.x from supported versions (never published to npm)
- **CONTRIBUTING.md**: Added Developer Certificate of Origin (DCO) section

## [1.2.0] - 2026-03-10

### Added

- **Zero-config hosted connection**: npm consumers no longer need manual hosted-service configuration
- **Hosted request enforcement**: strengthened server-side credit, scope, and ownership checks
- **Standardized error responses**: All 17 mcp-gateway error paths now return structured `{ error, message, upgrade_url?, retry_after? }` JSON

### Security

- Tightened API-key storage access controls
- Improved API-key lookup and scheduled credit maintenance
- Expanded authenticated request verification across hosted operations

### Fixed

- `.npmignore` now excludes `*.spec.ts`, `.tmp*`, `.tmp-scripts/`, `*secret*`, `*credential*`

## [1.1.0] - 2026-02-27

### Added

- **New CLI commands**: `sn autopilot`, `sn usage`, `sn loop`, `sn credits` for deterministic access to management tools
- **Modular CLI architecture**: Extracted `sn` subcommand logic into `src/cli/sn.ts` for better maintainability

### Changed

- Refactored `src/index.ts` to reduce file size and improve readability

## [1.0.0] - 2026-02-17

### Added

- **50+ MCP tools** across 19 modules: ideation, content, distribution, analytics, brand, screenshot, remotion, insights, youtube-analytics, comments, planning, quality, credits, autopilot, loop-summary, usage, and more
- **OAuth 2.1 authentication** with PKCE browser flow, device code flow, and API key paste
- **Scope-based access control**: `mcp:full`, `mcp:read`, `mcp:write`, `mcp:distribute`, `mcp:analytics`, `mcp:comments`
- **Hosted mode** with server-side scope, credit, and project enforcement
- **Secure credential storage**: macOS Keychain, Linux secret-tool, file fallback
- **Auto-configuration** for Claude Desktop and Claude Code
- **CLI tools**: `sn publish`, `sn preflight`, `sn quality-check`, `sn status`, `sn posts`, `sn refresh-analytics`
- **Loop summary tool** for closed-loop content optimization feedback
- **Credit balance and budget tracking** tools
- **658 unit tests** across 32 test files

### Changed

- **BREAKING**: Default scope for JWT users without explicit scopes changed from `mcp:full` to `mcp:read`. Users who relied on implicit full access must now request `mcp:full` explicitly when generating API keys or authenticating via device code. This follows the principle of least privilege — read-only by default, write access on request.

### Security

- JWT scope default changed from `mcp:full` to `mcp:read` (principle of least privilege)
- API key expiry validation (reject expired keys)
- Session ownership verification (prevent cross-user session hijack)
- Health endpoint split: public `/health` (minimal) vs authenticated `/health/details`
- Per-user rate limiting in HTTP mode (token bucket)
- Per-request budget isolation in HTTP mode (AsyncLocalStorage)
- Daily credit cap enforcement in gateway
- Pre-execution balance check for expensive operations (video/image generation)
- Server-side user and project ownership enforcement
- Per-user and operation-aware rate limiting
- Runaway automation protection
- Shell metacharacter injection detection
- Audit logging with PII-redacted params
- Kill switch for emergency halt of autonomous operations
- Subscription tier-based scope restrictions
- SSRF protection on media URL parameters
