# Upload session MCP App

The request_upload_session tool links this resource. File bytes go directly from the iframe to an owner-authorized, short-lived media.socialneuron.com upload capability. Tool arguments contain metadata only. Server-side session ownership, project scope, rollout flag, quota, actual-byte validation and finalization remain authoritative.

One ordered list, explicit Upload files action, keyboard file pickers and ordered drop. Upload retries keep the same selected File and request identifier while the iframe remains open; closing it releases file references. For resume after closing the view, use the authenticated browser upload page. A failed transfer never calls completion. Completion verifies each slot and completes the session only once every slot is ready.

The App needs the media-domain upload deployment and flag. Browser-link fallback remains available. Its resource CSP allows only https://media.socialneuron.com, no subframes or external resources. No host-provided email, JWT, identity claim or arbitrary URL grants upload authority.

Build with npm run typecheck and npm run build from this directory; the server's build:apps copies the self-contained bundle into dist/apps/upload-session/. Hosted and real-host acceptance remain release gates.

The production build uses esbuild to inline one browser IIFE into the existing HTML entry marker. It rejects extra outputs, retained imports, extra script tags and external template assets. Vite remains the development server; no single-file plugin is needed. The build does not load environment files.
