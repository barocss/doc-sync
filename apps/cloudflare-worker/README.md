# DocSync Cloudflare Worker & Edge Sandbox

Single-writer-per-room **Cloudflare Durable Objects** runtime for `@barocss/doc-sync` with zero external runtime dependencies, built-in multi-modal CRDT schema routing (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`), Hosted Edge MCP (`/v1/mcp`), AI Track-Changes Proposals, Cooperative Section Leases, Live SSE (`/v1/rooms/:id/events`), and an instant public Edge Sandbox at `GET /` and `GET /demo`.

## 1-Command Deploy (Public Edge Sandbox)

From the repository root:

```sh
npm ci
npm run build
node scripts/prepare-edge-sandbox.mjs
npx wrangler deploy --config apps/cloudflare-worker/wrangler.toml
```

Or run locally with Wrangler:

```sh
npm --workspace=@doc-sync/cloudflare-worker run dev
```

Once deployed, open `https://<your-worker>.workers.dev/`:
- **`GET /` and `GET /demo`**: Interactive side-by-side Alice (Light) / Bob (Dark) sandbox with Document, Whiteboard, and Spreadsheet tabs, live Ask AI (`POST /v1/rooms/:id/ask-ai`), and 409 Section Lease conflict tester.
- **`GET /cdn/v1/doc-sync-widget.js`**: Self-hosted 90 KB gzipped Shadow DOM Web Component bundle (`<doc-sync-editor>`, `<doc-sync-canvas>`, `<doc-sync-sheet>`).
- **`GET /ws?room=<id>` / `GET /rooms/<id>/ws`**: Durable Object WebSocket CRDT room (`canvas-*` / `board-*` automatically use `BUILTIN_GRAPHIC_SCHEMA`; `sheet-*` / `grid-*` automatically use `DEFAULT_SHEET_SCHEMA`).
- **`POST /v1/rooms/:id/ask-ai`**: Edge AI Copilot pipeline (acquires section lease -> calls `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` or built-in deterministic fallback -> creates a Track-Changes Proposal -> pushes live SSE).
- **`POST /v1/mcp`**: Hosted Edge MCP JSON-RPC 2.0 endpoint (`docsync_read_context`, `docsync_propose_edit`, `docsync_acquire_lease`, `docsync_release_lease`, `docsync_create_thread`, `docsync_list_runs`).

## Switching from Open Sandbox to Production Auth

Set secrets via Wrangler to enforce HS256 Room JWTs and Tenant API Keys:

```sh
wrangler secret put DOC_SYNC_JWT_SECRET --config apps/cloudflare-worker/wrangler.toml
wrangler secret put DOC_SYNC_API_KEYS --config apps/cloudflare-worker/wrangler.toml
# Optional: enable a real LLM provider for /v1/rooms/:id/ask-ai
wrangler secret put GEMINI_API_KEY --config apps/cloudflare-worker/wrangler.toml
```

Set `DOC_SYNC_SANDBOX_MODE = "false"` in `wrangler.toml` to disable permissive wildcard CORS headers.

## Running Unit Tests

```sh
npm --workspace=@doc-sync/cloudflare-worker test
```
