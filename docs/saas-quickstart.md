# DocSync Cloud SaaS Quickstart & Production Checklist

This guide walks you through running DocSync Cloud locally, embedding the 1-line `<doc-sync-editor>` widget, operating Channel Desk (`/desk`), and deploying to production with PostgreSQL, HttpOnly session auth, and Stripe billing webhooks.

---

## 1. Local Quickstart (30 seconds)

```bash
npm install
npm run build --workspace @barocss/doc-sync
npm run build --workspace @barocss/doc-sync-widget
node apps/cloud-server/src/index.ts
```

Open these URLs in your browser:
- **Live SaaS Demo**: `http://localhost:8080/demo` (side-by-side Shadow DOM widgets + AI Agent streaming & `@mention` replies)
- **Channel Desk Console**: `http://localhost:8080/desk` (active rooms, interactive thread inbox, widget preview, API keys, audit logs, webhook DLQ retry)
- **Raw WebSocket Playground**: `http://localhost:8080/`
- **Health Check**: `http://localhost:8080/healthz`

---

## 2. 1-Line Widget Embed

Drop the Shadow DOM Web Component into any web app:

```html
<script type="module" src="https://your-docsync-host/widget/index.js"></script>
<doc-sync-editor
  server-url="https://your-docsync-host"
  room-id="team-roadmap"
  auth-endpoint="/api/docsync-token"
  theme="auto"
  features="presence,threads"
></doc-sync-editor>
```

Your host backend exchanges its server-side Tenant API Key for a short-lived HS256 Room JWT via `POST /v1/rooms/:roomId/authorize`:

```ts
const res = await fetch("https://your-docsync-host/v1/rooms/team-roadmap/authorize", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${process.env.DOC_SYNC_API_KEY}`,
  },
  body: JSON.stringify({actor: currentUser.id, roles: ["read", "write"], ttlSec: 900}),
});
const {token} = await res.json();
```

---

## 3. Production Environment Variables (`apps/cloud-server`)

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` / `HOST` | No | HTTP & WebSocket bind address (defaults: `8080`, `0.0.0.0`). |
| `DATABASE_URL` | Recommended | PostgreSQL connection string (`npm install pg`). Automatically initializes and wires `PostgresStorageAdapter`, `PostgresThreadStore`, `PostgresWebhookOutbox`, `PostgresApiKeyStore`, and `PostgresAuditLogStore`. |
| `DOC_SYNC_JWT_SECRET` | Recommended | HS256 signing secret for multi-tenant Room JWTs (`/v1/rooms/:roomId/authorize`). |
| `DOC_SYNC_JWT_ISSUER` | No | JWT `iss` claim (default: `"doc-sync-cloud"`). |
| `DOC_SYNC_SESSION_SECRET` | Recommended | HMAC-SHA256 secret signing Channel Desk `HttpOnly; SameSite=Lax` session cookies (`SESSION_SECRET` alias also supported; defaults to `DOC_SYNC_JWT_SECRET` or random per-boot secret). |
| `DOC_SYNC_API_KEYS` | Recommended | JSON array of initial tenant API keys seeded idempotently on boot (e.g. `[{"key":"sk_live_...","tenantId":"acme","projectId":"docs","admin":true}]`). |
| `DOC_SYNC_DEFAULT_PLAN` | No | Default `QuotaEnforcer` plan tier (`free` \| `starter` \| `pro` \| `enterprise`). |
| `STRIPE_WEBHOOK_SECRET` | Optional | Stripe webhook signing secret (`whsec_...`) enabling `POST /v1/billing/stripe/webhook`. |
| `STRIPE_PRICE_MAP` | Optional | JSON object mapping Stripe Price IDs to plan tiers (e.g. `{"price_starter_monthly":"starter","price_pro_monthly":"pro"}`). |
| `COMPACT_EVERY` | No | Checkpoint compaction interval in changes (default: `64`). |

---

## 4. Control Plane Security & Operations

- **Channel Desk Session Auth**: Sign in at `/desk` using any active Tenant API Key (`POST /v1/desk/login`). The server issues an `HttpOnly; SameSite=Lax` cookie (`Secure` automatically enabled behind HTTPS reverse proxies via `x-forwarded-proto: https`) and never persists raw keys in `localStorage`. Revoking the backing API key immediately invalidates its Desk sessions.
- **API Key Lifecycle**: Manage keys via `/desk` or `/v1/keys` (`GET`, `POST`, `POST /v1/keys/:id/rotate`, `DELETE /v1/keys/:id`). Keys are stored strictly as SHA-256 hashes and verified in constant time.
- **Audit Logs & Compliance Export**: Query tenant-scoped Control Plane and AI pipeline mutations (`agent.pipeline.completed`, `api_key.*`, `webhook.*`, `room.authorized`, `desk.login/logout`, `billing.*`) via `GET /v1/audit-logs?action=...&actor=...&format=json|csv&limit=500`, or click **Export CSV** in `/desk`.
- **Stripe Billing Webhooks**: Point your Stripe webhook endpoint to `POST https://your-docsync-host/v1/billing/stripe/webhook` and subscribe to `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, and `invoice.payment_failed`. Include `metadata.tenantId` on Checkout Sessions / Subscriptions so `QuotaEnforcer` upgrades or downgrades the tenant immediately.

---

## 5. AI-Agent-Native Collaboration Endpoints

DocSync Cloud ships first-class primitives for AI Agents collaborating alongside humans:

- **Real-Time Room SSE Stream**: `GET /v1/rooms/:roomId/events?token=<RoomJWT>` pushes `proposal.*`, `lease.*`, `thread.*`, and `agent.run.*` events live to `<doc-sync-editor>` and external listeners.
- **Anchor-Bound AI Proposals (Track-Changes)**: `POST /v1/rooms/:roomId/proposals`, `POST .../accept`, `POST .../reject`, and `POST .../revert` (1-click rollback).
- **Cooperative Section Leases**: `POST /v1/rooms/:roomId/leases` acquires a TTL soft-lock (`409 lease_conflict` on multi-agent collision without blocking humans).
- **Autonomous Ask AI**: Set `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` (or leave unset for the local fallback) and call `POST /v1/rooms/:roomId/ask-ai` or use the inline **Ask AI** bar in `<doc-sync-editor features="presence,threads,proposals">`.
- **AI Agent Runs & Kill-Switch**: Track token/cost telemetry via `/v1/rooms/:roomId/agent-runs` and halt active runs mid-stream via `POST /v1/rooms/:roomId/agent-runs/:runId/cancel` (or from Channel Desk `/desk`).
- **Hosted HTTP MCP Gateway**: Point any MCP client to `POST /v1/mcp` with a Tenant API key to invoke `docsync_read_context`, `docsync_propose_edit`, `docsync_acquire_lease`, `docsync_release_lease`, `docsync_create_thread`, and `docsync_list_runs`.
- **Multi-Agent Pipelines (Writer → Reviewer → Refiner)**: Invoke `POST /v1/rooms/:roomId/agent-pipeline` (or `createDocSyncAiClient(...).runAgentPipeline(...)`) to chain Writer draft proposals, Reviewer anchored review threads, optional Refiner revisions, inter-stage Kill-Switch checks, and compliance audit entries.
- **Multi-Modal Shadow DOM Widgets**: Embed `<doc-sync-editor>`, `<doc-sync-canvas>` (whiteboard on `canvas-*` rooms), or `<doc-sync-sheet>` (spreadsheet with live formulas on `sheet-*` rooms) from `@barocss/doc-sync-widget` — try all three live at `/demo`.
- **Enterprise AI Guardrails**: Embed `agentPolicy: { mode: "propose_only", allowedSections: ["summary"] }` in `POST /v1/rooms/:roomId/authorize` and enforce monthly USD spend caps via `QuotaEnforcer` (`402 ai_budget_exceeded`).

---

## 6. Production Deployment Checklist

- [ ] Set `DATABASE_URL` and install `pg` so rooms, anchor threads, webhook subscriptions, API keys, audit logs, AI proposals, and AI agent runs persist in PostgreSQL.
- [ ] Configure strong random secrets for `DOC_SYNC_JWT_SECRET` and `DOC_SYNC_SESSION_SECRET`.
- [ ] Terminate TLS at your reverse proxy / load balancer and forward `x-forwarded-proto: https` + WebSocket `Upgrade` headers to `/ws`.
- [ ] Configure `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_MAP`, and `STRIPE_PORTAL_URL` for automated billing tiers and self-serve Customer Portal.
- [ ] Configure `GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` if enabling live LLM responses on `/v1/rooms/:roomId/ask-ai`.
- [ ] Monitor `GET /healthz` for liveness/readiness probes and inspect dead-letter webhooks and active AI runs in `/desk`.
