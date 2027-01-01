# Studio views

The calendar, results and picture views in the Studio design. One file serves all three: the first answer from the server says which one to draw.

They replace only the page behind `open_content_calendar`, `open_analytics_pulse` and the media preview, and only when `MCP_STUDIO_VIEWS_ENABLED=true` on the hosted server (off by default). Tool names, inputs and resource addresses stay the same. If the Studio file is missing, the server uses the old page.

- `calendar.ts`: a week of posts, each drawn as its network shows it. A person can change a time; the server refuses if someone else moved the post first. The server reads UTC weeks, so times are in UTC and say so.
- `results.ts`: the latest numbers by network. It does not compare networks when there are too few posts.
- `picture.ts`: the checked picture loader from `apps/media-preview`, with plainer words. Hosts open this view for every `get_media_url` answer, so with the switch on that tool shows the picture unless the call says `include_preview: false`. A link-only answer offers "Show it here"; a stored video plays; anything else says why in words, with no empty frame.

Rules to keep:

- Text from posts is only ever placed as text, never as HTML.
- Drafting or planning is asked for in the chat. A view never writes, posts or spends by itself.
- With the switch on, the calendar also gets the start of each caption (300 characters) and the media type. When `MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN` is set it also gets the storage key of each post's file, and asks `get_media_url` for a short-lived address to draw it. A post whose file is not in our storage says to open Social Neuron.
- The host is reached through `apps/shared/studio-host.ts`: MCP Apps first, `window.openai` when no result arrives that way.
- Colours, type and network drawings come from `apps/post-review`.

`npm run build:apps` in `mcp-server` type-checks and bundles it. The bridge library comes from `apps/media-preview/node_modules`, so run `npm run install:apps` first.
