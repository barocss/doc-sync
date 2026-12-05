# DocSync SaaS Quickstart & Production Checklist

This guide covers running the full multi-tenant DocSync stack locally and deploying it to production (Node.js + PostgreSQL or Cloudflare Workers Durable Objects).

## 1. Run Locally in 60 Seconds

```bash
npm run build --workspace @barocss/doc-sync
npm run build --workspace @barocss/doc-sync-widget
node apps/cloud-server/src/index.ts
```

Open in your browser:
- `http://127.0.0.1:8080/demo` — Side-by-side `<doc-sync-editor>` widgets (Light + Dark) with live Rich-Text marks, CRDT anchor threads, and one-click AI Agent Copilot streaming / `@agent-copilot` mention replies.
- `http://127.0.0.1:8080/desk` — Channel Desk admin console (live connections, tenant usage buckets, plan quota remaining, 1-line embed snippet generator, Room JWT minting, and webhook subscription manager).
- `http://127.0.0.1:8080/healthz` — Health & storage readiness endpoint.

## 2. One-Line Widget Embed (`@barocss/doc-sync-widget`)

Embed a Shadow DOM collaborative editor anywhere with two lines of HTML:

```html
<script type="module" src="https://your-docsync-host.example/widget/index.js"></script>
<doc-sync-editor
  server-url="https://your-docsync-host.example"
  room-id="contract-1"
  auth-endpoint="/api/docsync-token"
  theme="auto"
  features="presence,threads"
></doc-sync-editor>
```

Your backend `/api/docsync-token` endpoint calls `POST /v1/rooms/:roomId/authorize` with your server-side tenant API key (`Authorization: Bearer sk_live_...`) and returns `{ token }` to the browser.

For local-only or WebRTC P2P mode without a cloud server:

```html
<doc-sync-editor room-id="offline-note" features="offline-p2p"></doc-sync-editor>
```

## 3. Control Plane APIs (`apps/cloud-server`)

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/rooms/:roomId/authorize` | Tenant API Key | Mint short-lived HS256 Room JWT (`tenantId:projectId:roomId`) |
| `GET /v1/usage` | Tenant API Key | Tenant-scoped usage rollup buckets & live connections |
| `GET /v1/desk/overview` | Tenant API Key | Channel Desk KPIs, quota status, and recent webhook deliveries |
| `GET/POST /v1/rooms/:roomId/threads` | Room JWT | List or create CRDT anchor-bound comment threads (`429` on quota) |
| `POST /v1/rooms/:roomId/threads/:id/comments` | Room JWT | Reply to a thread with `@mention` extraction |
| `PATCH /v1/rooms/:roomId/threads/:id` | Room JWT | Resolve or reopen a thread |
| `GET/POST/DELETE /v1/webhooks` | Tenant API Key | Manage tenant webhook subscriptions (secrets masked on read) |
| `POST /v1/webhooks/:id/test` | Tenant API Key | Dispatch an HMAC-SHA256 signed test event |

## 4. Production Environment Variables

### Track 1: Node.js + PostgreSQL (`apps/cloud-server`)

```bash
PORT=8080
DATABASE_URL=postgres://<user>:<password>@<host>:5432/docsync
DOC_SYNC_JWT_SECRET=<32+ byte random secret>
DOC_SYNC_JWT_ISSUER=doc-sync-cloud
DOC_SYNC_API_KEYS='[{"key":"sk_live_acme","tenantId":"acme","projectId":"docs"}]'
```

When `DATABASE_URL` is configured, `apps/cloud-server` automatically initializes:
- `PostgresStorageAdapter` (WAL + checkpoint compaction)
- `PostgresThreadStore` (`doc_sync_threads`, `doc_sync_thread_comments`)
- `PostgresWebhookOutbox` (`doc_sync_webhook_subscriptions`, `doc_sync_webhook_deliveries`)

### Track 2: Cloudflare Workers + Durable Objects (`apps/cloudflare-worker`)

Set the following Worker secrets/vars in `wrangler.toml` or via `wrangler secret put`:
- `DOC_SYNC_JWT_SECRET`
- `DOC_SYNC_API_KEYS`
- `DOC_SYNC_PLANS` (optional per-tenant `QuotaEnforcer` plan JSON)

## 5. AI Agent Participant SDK

Connect an LLM worker as a first-class collaborative actor:

```ts
import {createAgentParticipant} from "@barocss/doc-sync/server";

const agent = createAgentParticipant({
  serverUrl: "https://your-docsync-host.example",
  roomId: "contract-1",
  agentId: "agent-copilot",
  name: "DocSync AI",
  token: roomJwt,
});

agent.connect();
await agent.streamInsert(llmTokenStream, {delayMs: 20});
await agent.respondToMentions(({comment}) => `Reviewed: ${comment.body}`);
```

## 6. Pre-Deploy Verification Checklist

- [ ] `npm run build --workspace @barocss/doc-sync`
- [ ] `npm run build --workspace @barocss/doc-sync-widget`
- [ ] `npm run typecheck --workspace @barocss/doc-sync`
- [ ] `npm run typecheck --workspace @barocss/doc-sync-widget`
- [ ] `npm run check:readmes`
- [ ] `npm run docs:build && npm run docs:check`
- [ ] `node --test apps/cloud-server/test/cloud-server.test.ts apps/cloudflare-worker/test/cloudflare-worker.test.ts packages/doc-sync/test/saas-extensions.test.ts packages/doc-sync-widget/test/widget.test.ts`
