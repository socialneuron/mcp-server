# Tool Reference

The `@socialneuron/mcp-server` npm package registers **91 public tools** over stdio, grouped below by the [scope](../README.md#scopes) they require. The hosted endpoint at [`mcp.socialneuron.com`](https://mcp.socialneuron.com) exposes the HTTP public surface — query [`/.well-known/mcp/server-card.json`](https://mcp.socialneuron.com/.well-known/mcp/server-card.json) for the live list.

> Generated from the runtime registry by `npm run build:docs`. Do not edit by hand.

## Read & Discovery

_Scope: `mcp:read` — Plan availability: see [pricing](https://socialneuron.com/pricing)._

| Tool | Description |
|------|-------------|
| `audit_brand_colors` | Audit content colors against the brand palette using perceptual color distance (Delta E 2000). Returns per-color compliance scores and identifies the closest brand color for each input. |
| `capture_app_page` | Navigate to a Social Neuron app page and take a full-page screenshot. Logs in with test credentials, navigates to the specified page, waits for content to load, then captures a screenshot. Output is saved to public/assets/screenshots/. |
| `capture_screenshot` | Take a screenshot of any URL. Launches a headless Chromium browser, navigates to the URL, and captures either the full page or a specific CSS selector. No login is performed. |
| `check_brand_consistency` | Check if content text is consistent with the brand voice, vocabulary, messaging, and factual claims. Returns per-dimension scores (0-100) and specific issues found. Use this to validate scripts, captions, or post copy before publishing. |
| `check_pipeline_readiness` | Pre-flight check before a content pipeline run. Verifies: sufficient credits for estimated_posts, active OAuth on target platforms, brand profile exists, no stale insights. Returns pass/fail with specific issues to fix before running the pi |
| `check_status` | Poll an async job started by generate_video, generate_image or generate_music. Returns status (queued/processing/completed/failed), progress %, and result URL on completion. Poll every 10-30s for video, 5-15s for images. On "failed" status, |
| `explain_brand_system` | Explains what brand data is available vs missing for a project. Returns a human-readable summary of completeness, confidence levels, and recommendations for improving the brand profile. |
| `export_design_tokens` | Export brand palette and typography as design tokens. Supports CSS custom properties, Tailwind config, and Figma Tokens JSON formats. |
| `extract_brand` | Return suggested brand details inferred from a website or supported social-profile URL. Results can be sparse or use inferred defaults; the user should review them before they are saved. Accepts URLs, not pasted brand text. |
| `extract_url_content` | Fetch an accessible article or product page and return an AI-generated summary for repurposing, not verbatim page text. Returns title and description, with available features/key points, benefits, usp and suggested_hooks. Choose article for |
| `fetch` | Fetch a public Social Neuron knowledge document by ID. Use IDs returned by the search tool. |
| `fetch_analytics` | Read stored project-scoped performance. Returns the latest cumulative snapshot per post selected by capture time (default 30 days), with capture/publication dates and missing-metric coverage. Totals are not growth during that window. Filter |
| `fetch_trends` | Get current trending topics for content inspiration. Source "youtube" returns trending videos with view counts, "google_trends" returns rising search terms, "rss"/"url" extracts topics from any feed or page. Results cached 1 hour — set forc |
| `find_next_slots` | Find optimal posting time slots for one brand/project based on preferred posting times and that project's existing schedule. Returns non-conflicting slots sorted by engagement score. |
| `get_account_status` | One-call readiness check for this Social Neuron connection. Returns granted MCP scopes (and which are missing), connected social platforms with status, credit balance, and concrete next steps. Useful at the start of a session: it reports wh |
| `get_best_posting_times` | Analyze project-scoped post analytics data to find the best times to post for maximum engagement. Returns the top 5 time slots (day of week + hour) ranked by average engagement. |
| `get_brand_profile` | Load the active persisted brand profile for a project from brand_profiles. |
| `get_brand_runtime` | Fetches a project's 4-layer brand runtime: messaging (value props, pillars, proof points), voice (tone, vocabulary, blocked terms), visual identity (palette, typography, composition), and audience details (archetype, target). Includes extra |
| `get_budget_status` | Inspect locally tracked estimates and configured local limits for this HTTP request or stdio process. HTTP counters reset every request: this is not a cumulative conversation budget or authoritative billing ledger. Use get_credit_balance fo |
| `get_content_plan` | Load a persisted content plan by its UUID — returns the full plan including all posts, scheduling status, and approval state. Use to inspect a plan before update_content_plan or schedule_content_plan. plan_id comes from save_content_plan, p |
| `get_credit_balance` | Check remaining credits, monthly allocation and usage. Useful before expensive operations: generate_video costs 30-1000 credits (dynamic models can run higher based on duration/audio/resolution), generate_image costs 15-50. Returns current  |
| `get_generation_options` | Read current image model IDs and customer credit estimates before generation. No charge, reservation, or account/provider availability check. Estimates do not confirm request-limit availability. Pass the approved max_credits to generate_ima |
| `get_ideation_context` | Get synthesized ideation context from performance insights. Returns the same prompt-injection context used by ideation generation. |
| `get_loop_summary` | Get a one-call dashboard summary of the feedback loop state (brand profile, recent content, and current insights). |
| `get_mcp_usage` | Get your MCP API usage breakdown for the current billing month. Shows per-tool call counts and credit usage. Useful for monitoring API consumption and staying within tier limits. |
| `get_media_url` | Get a fresh download URL for stored media when a previous URL has expired. Pass the r2_key from upload_media or check_status, or the job_id from check_status. If durable storage is still pending, the response may be marked `ephemeral: true` |
| `get_niche_inspiration` | Read stored, QA-filtered niche inspiration for the project. Returns source links, reported metrics, inferred text-based patterns, and an original-content drafting template. Video and audio observations and high performance are not verified. |
| `get_performance_insights` | Query project-scoped performance insights derived from post analytics. Returns metrics like engagement rate, view velocity, and click rate aggregated over time. Use this to understand what content is performing well. |
| `get_pipeline_status` | Check status of a pipeline run, including stages completed, pending approvals, and scheduled posts. |
| `get_recipe_details` | Get full details of a recipe template including all steps, input schema, and estimated costs. Pass project_id to read a recipe scoped to that accessible brand; omit it for global templates only. Use execute_recipe in preview mode to obtain  |
| `get_recipe_run_status` | Check the status of a running recipe execution. Shows progress, current step, credits used, and outputs when complete. |
| `get_skill` | Fetch the full body of a single Social Neuron skill by slug — the hand-maintained strategy/specs plus the machine-maintained "what's working now" compiled section. For when the user wants the actual playbook for a platform (e.g. "show me th |
| `list_compositions` | List all available Remotion video compositions defined in Social Neuron. Returns composition IDs, dimensions, duration, and descriptions. Use this to discover which compositions exist. |
| `list_connected_accounts` | Check which social platforms have active OAuth connections for posting. schedule_post takes account ids from this list (and picks the account itself when a platform has only one). Pass project_id to list the accounts for a specific brand/pr |
| `list_plan_approvals` | List approval items for a content plan, optionally filtered by status (pending / approved / rejected / edited). Use to check what needs review before scheduling, or to audit decisions after the fact. plan_id comes from get_content_plan or s |
| `list_recent_posts` | List recent published and scheduled posts with status, platform, title, and timestamps. Use to check what has been posted before planning new content, or to find post IDs for fetch_analytics. Filter by platform or status to narrow results. |
| `list_recipes` | List available recipe templates. Recipes are pre-built multi-step workflows like "Weekly Instagram Calendar" or "Product Launch Sequence" that automate common content operations. Use this to discover what recipes are available before runnin |
| `list_skills` | List Social Neuron content workflow skills available to the authenticated user. A skill is a brand-locked multi-step pipeline (research → hook → script → visuals → voice → captions → assembly → quality gate → schedule) inspired by documente |
| `preview_skill` | Preview only: returns a structured run preview, estimated credits, and a dashboard deep link — it does not execute the skill. Reads the local workflow manifest and echoes supplied inputs. Estimates are not a quote. Open the dashboard link t |
| `quality_check` | Score post quality across 7 categories: Hook Strength, Message Clarity, Platform Fit, Brand Alignment, Novelty, CTA Strength, and Safety/Claims. Each scored 0-5, total 35. Default pass threshold is 26 (~75%). Run after generate_content and  |
| `quality_check_plan` | Batch quality check all posts in a content plan. Returns per-post scores and aggregate pass/fail summary. Catches low-quality posts in a plan from plan_content_week before the plan is scheduled. |
| `search` | Search public Social Neuron product, integration, developer, and MCP tool knowledge. Uses the standard ChatGPT MCP search schema and never returns private account content. |
| `search_tools` | Search available tools by name, description, module, or scope. Use "name" detail (~50 tokens) for quick lookup, "summary" (~500 tokens) for descriptions, "full" for complete input schemas. Useful when the right tool is unclear; filter by mo |
| `suggest_next_content` | Suggest next content topics based on performance insights, past content, and competitor patterns. No AI call, no credit cost — purely data-driven recommendations. |
| `visual_gate_constraints` | Read the per-layout field constraints used by the visual QA gate (font size, effective width, max lines per field). Useful when generating slide text — lets you produce content that fits the first time. Returns the same TEMPLATE_FIELD_CONST |
| `visual_quality_check` | Run a pre-render visual QA check on carousel slides before publishing. Predicts text overflow against the per-layout font-size and container constraints of the rendering templates. Does NOT call vision OCR (that runs in the background rende |
| `wait_for_connection` | Poll until a platform connection becomes active, while the user completes the browser OAuth flow started by `start_platform_connection`. Returns when the account row appears with status=active, or when the timeout elapses. Default timeout 5 |

## Analytics

_Scope: `mcp:analytics` — Plan availability: see [pricing](https://socialneuron.com/pricing)._

| Tool | Description |
|------|-------------|
| `detect_anomalies` | Detect significant performance changes: spikes, drops, viral content, trend shifts. Compares current period against previous equal-length period. No AI call, no credit cost. |
| `fetch_youtube_analytics` | Fetch YouTube channel analytics. Supports channel overview, daily breakdown, video-specific metrics, and top-performing videos. Requires a connected YouTube account. |
| `generate_performance_digest` | Generate a performance summary for a time period. Includes metrics, trends vs previous period, top/bottom performers, platform breakdown, and actionable recommendations. No AI call, no credit cost. |
| `refresh_platform_analytics` | Queue analytics refresh jobs for posts from the last 7 days in one project across its connected platforms. fetch_analytics reads the refreshed data once the jobs finish. Returns immediately — data updates asynchronously over the next 1-5 mi |

## Content Creation & Management

_Scope: `mcp:write` — Plan availability: see [pricing](https://socialneuron.com/pricing)._

| Tool | Description |
|------|-------------|
| `adapt_content` | Rewrite existing content for a different platform — adjusts character limits, hashtag style, tone, and CTA format automatically. Useful when the same message is needed on several platforms. Pass project_id to apply platform-specific voice o |
| `cancel_async_job` | Cancel an owned pending async generation/render job before a worker starts it. If credits were already debited, the backend attempts an idempotent refund and reports the result. Processing or terminal jobs are not cancellable. |
| `create_carousel` | End-to-end carousel creation: generates slide text + kicks off image generation for each slide in parallel. project_id may be omitted only when exactly one project is accessible; multi-project and zero-project accounts fail closed before ge |
| `create_plan_approvals` | Create pending approval rows for each post in a content plan — one row per post, status="pending". Works on a plan submitted with submit_content_plan_for_approval and materialises its approval queue. Each entry in posts becomes a row that r |
| `create_storyboard` | Plan a multi-scene video storyboard with AI-generated prompts, durations, captions, and voiceover text per frame. Use before generate_video or generate_image to create cohesive multi-shot content. Include brand_context from get_brand_profil |
| `delete_carousel` | Delete an owned carousel content-history record from one project. Stored media is retained until the normal retention cleanup; this does not delete already-published platform posts. |
| `delete_content_plan` | Permanently delete an owned content plan in one project. This does not cancel posts that were already scheduled from the plan. |
| `execute_recipe` | Preview a recipe template, its full steps, effects, and stored credit estimate for an explicit project without starting a run. After reviewing it, execute with its preview_fingerprint plus dry_run=false, confirm=true, and approval_confirmed |
| `generate_carousel` | Generate carousel slide content (headlines, body text, emphasis words per slide). Supports Hormozi-style authority format and educational templates. Returns structured slide data — render visually then publish via schedule_post with media_t |
| `generate_content` | Create a script, caption, hook, or blog post tailored to a specific platform. Pass project_id to auto-load brand profile and performance context, or use the fuller context from get_ideation_context. project_id may be omitted only when exact |
| `generate_image` | Start an async AI image generation job — returns a job_id immediately. Poll with check_status every 10-15s until complete. Costs 15-50 credits depending on model. Use for social media posts, carousel slides, or as input to generate_video (i |
| `generate_music` | Start an async AI music generation job (Suno) from a description. Returns a job_id immediately. Poll with check_status every 10-20s until complete; the finished track is an mp3 whose URL check_status returns (use get_media_url with the job_ |
| `generate_video` | Start an async AI video generation job — returns a job_id immediately. Poll with check_status every 10-30s until complete. Available models and accepted options are defined by the live input schema. Credit usage varies by model, duration, a |
| `generate_voiceover` | Generate a voiceover audio file for video narration. Returns an R2-hosted audio URL. Use after create_storyboard to add narration to each scene, or standalone for podcast intros and ad reads. Pass project_id to keep the asset with the corre |
| `plan_content_week` | Generate a full content plan with platform-specific drafts, hooks, angles, and optimal schedule times. Pass a topic or source_url — brand context and performance insights auto-load via project_id. Output feeds directly into quality_check_pl |
| `render_template_video` | Render a Remotion template video in the cloud. Creates an async render job that is processed by the production worker, uploaded to R2, and tracked via async_jobs. Returns a job ID that can be polled with check_status. Costs credits based on |
| `respond_plan_approval` | Approve, reject, or edit a single pending plan approval item. Use to act on items surfaced by list_plan_approvals. decision="edited" REQUIRES edited_post containing the modified post fields — passing "edited" without edited_post returns an  |
| `run_skill` | Preview only: returns a structured run preview, estimated credits, and a dashboard deep link — it does not execute the skill. Reads the local workflow manifest and echoes supplied inputs. Estimates are not a quote. Open the dashboard link t |
| `save_brand_profile` | Save (or replace) the active brand profile for a project — voice, target audience, content pillars, claims, etc. For saving a draft from extract_brand once the user has reviewed it, or edits the user makes to the profile. brand_context is t |
| `save_content_plan` | Save a content plan to the database for team review, approval workflows, and scheduled publishing. Creates a plan_id you can reference in get_content_plan, update_content_plan, and schedule_content_plan. |
| `submit_content_plan_for_approval` | Create pending approval items for each post in a plan and mark plan status as in_review. |
| `update_content_plan` | Edit individual posts in a persisted content plan — change caption, title, hashtags, hook, or angle. For revising drafts in a plan loaded with get_content_plan, before scheduling. Each post_updates entry must include post_id from the loaded |
| `update_platform_voice` | Update platform-specific voice overrides (samples, tone/style, CTA/hashtag strategy). |
| `upload_media` | Upload media to durable storage. Returns an r2_key that can be passed to schedule_post. Three input modes: (1) local file path (stdio mode only), (2) public URL fetched by the server, (3) inline base64 via file_data (remote agents, ≤10MB de |

## Publishing & Scheduling

_Scope: `mcp:distribute` — Plan availability: see [pricing](https://socialneuron.com/pricing)._

| Tool | Description |
|------|-------------|
| `cancel_scheduled_post` | Cancel an owned draft, pending, or scheduled post before publishing starts. This closes its pending schedule job first; it refuses once a worker has claimed the publication. |
| `reschedule_post` | Move an existing pending or scheduled post to a new future time without creating a duplicate. Pass project_id for the post's brand. expected_scheduled_at is recommended: it prevents overwriting a change made in another client after the cale |
| `schedule_content_plan` | Schedule all posts in a content plan. Optionally auto-assigns time slots and runs quality checks before scheduling. Supports dry-run mode. |
| `schedule_post` | Publish or schedule a post to connected social platforms. Needs a connected account for each target platform (see `list_connected_accounts`). A platform that is not connected needs a one-time browser connection on socialneuron.com (`start_p |
| `start_platform_connection` | Begin connecting a social platform (Instagram, TikTok, YouTube, etc.). Returns a single-use deep link the user opens in a browser to complete the one-time OAuth handshake on socialneuron.com. This is NOT another OAuth in Claude — platform c |

## Engagement

_Scope: `mcp:comments` — Plan availability: see [pricing](https://socialneuron.com/pricing)._

| Tool | Description |
|------|-------------|
| `delete_comment` | Delete a YouTube comment (YouTube only today). Only works for comments owned by the authenticated channel. |
| `list_comments` | List YouTube comments (YouTube only today) — pass video_id (11-char string, e.g. "dQw4w9WgXcQ") for a specific video, or omit for recent comments across all channel videos. Returns comment text, author, like count, and reply count. Use page |
| `moderate_comment` | Set a YouTube comment's moderation status to published (approve) or rejected (reject). Requires channel-owner access; returns success or an API error. Use list_comments to obtain comment_id. |
| `post_comment` | Post a new top-level comment on a YouTube video (YouTube only today), authored as the connected channel. Use for proactive engagement on your own videos. For replies to existing comments use reply_to_comment instead — this tool only creates |
| `reply_to_comment` | Reply to a YouTube comment (YouTube only today). Get the parent_id from list_comments results. Reply appears as the authenticated channel. Use for community engagement after checking list_comments for questions or feedback. |

## Autopilot & Automation

_Scope: `mcp:autopilot` — Plan availability: see [pricing](https://socialneuron.com/pricing)._

| Tool | Description |
|------|-------------|
| `auto_approve_plan` | Batch auto-approve posts in a content plan that meet quality thresholds. Posts below the threshold are flagged for manual review. |
| `create_autopilot_config` | Create a new autopilot configuration for automated content pipeline execution. Defines schedule, credit budgets, and approval mode. |
| `delete_autopilot_config` | Permanently delete an owned autopilot configuration in one project. Historical runs and already-published posts are retained. |
| `get_autopilot_status` | Get autopilot system overview: active config count, recent execution results, credits consumed, and next scheduled run time. Use as a dashboard check before modifying autopilot settings. |
| `list_autopilot_configs` | List autopilot configurations showing schedules, credit budgets, last run times, and active/inactive status. Use to check what is automated before creating new configs, or to find config_id for update_autopilot_config. |
| `update_autopilot_config` | Update an existing autopilot configuration. Can enable/disable, change schedule, or modify credit budgets. |
