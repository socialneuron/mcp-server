# Existing image preview

This opt-in MCP App displays an owned stored image in an iframe. URL-only results never set the image source. The server provides access metadata; image bytes do not pass through MCP tool results. Refresh uses the same generation job when present, otherwise the same durable R2 key through the host bridge and performs one automatic retry per preview request or explicit refresh.

`npm run build` reuses the upload-session single-HTML bundler. This App has its own manifest and lock, matching upload-session dependency versions. The parent `install:apps` installs it, and `build:apps` type-checks and bundles it before copying its artifact into server dist.

Offline interaction tests use fake DOM elements and never fetch an image. Actual host iframe rendering remains a separate verification step. Link expiry does not delete the stored image.

The view is advertised only for App-capable registrations when `MCP_MEDIA_PREVIEW_APP_ENABLED=true`; the default is off. `include_preview` must also be explicitly requested. A loaded image stays visible after access expires. Reopening or reloading can renew access; no keepalive loop runs.


## Media origin configuration

Set `MCP_MEDIA_PREVIEW_RESOURCE_ORIGIN` to the exact HTTPS origin used by the ownership-checked R2 signer before enabling or deploying the preview. Use the account host or its bucket-prefixed host, without credentials, a port, path, query, fragment or wildcard. Copy only the origin, never a complete signed URL. This is separate from `MCP_APP_UI_DOMAIN`, which identifies the iframe's UI origin.

The resource CSP permits images from only that configured origin. Initial results and refresh results must match the same origin captured when the session was registered. The ownership signer still controls access to the stored object; matching the origin does not grant access to other users' media.

With no configured media origin, the template advertises no external resource domains and requested previews return `status: unavailable` with `reason: unconfigured`. URL-only signing remains available, and no wildcard fallback is used. When the preview flag is enabled, configuration is checked at module load before the HTTP listener starts: invalid nonempty configuration stops startup without including its value in the error; a missing origin logs an operator warning. The hosted preview flag remains off by default, including for stdio clients.

Release verification: set the verified deployment origin, restart the MCP service, inspect the served resource CSP, and test an existing owned image plus Refresh access in the intended host. Run a fresh submission scan before calling the policy finding resolved. No generated media or paid retry is needed for this check.
