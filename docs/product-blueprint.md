# DocSync Channel-Based Collaborative SaaS Product Blueprint

This document defines the product positioning, target customer segments,
feature tiers, pricing/quota model, embeddable widget contract, and platform
expansion roadmap for turning **DocSync** into a **channel-based embeddable
collaborative editing SaaS** (modeled after Channel Talk's workspace-per-channel
plug-in distribution, built on DocSync's schema-driven CRDT core).

## 1. Positioning: Channel-Based Embed vs. Low-Level Developer Infra

| Dimension | Low-Level Infra (Liveblocks-style) | Channel-Based Embed SaaS (DocSync Cloud) |
| --- | --- | --- |
| **Unit of sale** | Project API key + usage-based billing | **Channel (`tenantId:projectId`) subscription + add-ons** |
| **Integration** | Engineers assemble hooks, editor bindings, and comment UI | **One-line `<doc-sync-editor>` Shadow DOM embed** with editor, cursors, and comment sidebar |
| **Primary buyer** | Frontend / platform engineers | **PMs, founders, and operations teams** optimizing time-to-market |
| **Architecture mapping** | Raw rooms & storage primitives | Maps 1:1 to `formatScopedDocId`, Room JWT (`POST /v1/rooms/:id/authorize`), `UsageMeter`, `ThreadStore`, and `WebhookDispatcher` |

## 2. Target Customer Segments

1. **Vertical B2B SaaS Products (Fastest Monetization)**
   - **Examples**: CRM (account notes, proposals), LegalTech (contract review & clause comments), EdTech/LMS (live instructor-student feedback), EMR/Healthcare, ERP, and groupware.
   - **Value proposition**: Embed Notion-grade collaborative editing, presence cursors, and anchored comments in days instead of dedicating senior engineers for months.
2. **AI Workspaces & Human-in-the-Loop App Builders**
   - **Examples**: AI drafting, report generation, spec review, and marketing copy platforms.
   - **DocSync advantage**: Native bot presence (`BotCharacter`, `BotActivity`), bounded reads, conditional edits, and owner proposal workflows (`apps/bot`, MCP) enable humans and AI agents to co-edit the same document safely.
3. **Security-Sensitive & Air-Gapped Enterprises (Finance, Manufacturing, Public, Healthcare)**
   - **Examples**: Organizations unable to place sensitive documents on public SaaS suites.
   - **DocSync advantage**: Identical core runs as a **self-hosted VPC Docker container** (`apps/cloud-server` + Postgres) or **offline/LAN WebRTC P2P** (`LocalPeerHost` + `RtcDataChannelSocket`).
4. **Agencies, SIs, and Internal Tool Teams**
   - **Examples**: Teams delivering customer portals or internal dashboards across mixed frontend stacks (React, Vue, Rails, JSP, plain HTML) using a framework-agnostic Web Component.

## 3. Feature Scope & Packaging Tiers

| Tier | Included Capabilities | Strategic Role |
| --- | --- | --- |
| **Core (Free / Starter)** | One-line `<doc-sync-editor>` Shadow DOM widget, rich-text CRDT editing (ProseMirror/Tiptap/Slate/Lexical), Presence cursors & avatars, auto-reconnect, basic checkpoint persistence | **5-minute activation hook** |
| **Paid Core (Growth / Business)** | Anchor-bound comment threads, `@mentions` & reactions, **Suggestion / Track Changes mode**, granular roles (`read` / `comment` / `write` / `admin`), version history timeline & v2 provenance recovery, signed Webhooks (`HMAC-SHA256`) + Slack/email notifications, **Channel Desk** admin console | **Primary B2B conversion drivers** |
| **Enterprise & Add-ons** | **AI Co-Author Add-on** (bot summaries & review proposals), custom schema builder & non-additive schema migrations (`#41`), offline editing + WebRTC P2P sync, audit logs, SAML SSO, dedicated region or self-hosted VPC Docker license | **High ACV & retention** |

### Channel-Based Pricing & Quota Model

Each customer workspace maps to one **Channel** (`tenantId:projectId`), metered directly by `UsageMeter`:

| Plan (per Channel / month) | Concurrent Connections | Monthly Active Rooms (MAR) | Checkpoint Retention | Highlights |
| --- | --- | --- | --- | --- |
| **Free (\$0)** | 10 | 20 | 7 days | Core editing & Presence, DocSync badge |
| **Growth (\$49)** | 100 | 500 | 90 days | Anchored threads, 3 Webhooks, custom theme |
| **Business (\$199)** | 500 | 5,000 | 1 year | Offline P2P, audit log, `kid` key rotation, unlimited Webhooks |
| **Enterprise (Custom)** | Unlimited | Unlimited | Unlimited | Dedicated region (Seoul/Tokyo), VPC self-hosting, SLA |

Optional add-ons per channel: **AI Authoring Bot** (per-proposal / token pack) and **Concurrency & Storage Packs** backed by `UsageMeter` rollups.

## 4. One-Line Embed Widget (`@barocss/doc-sync-widget`) & Channel Desk

### Embeddable Web Component Contract

```html
<script type="module" src="https://cdn.docsync.cloud/widget/v1.js"></script>
<doc-sync-editor
  server-url="https://sync.docsync.cloud"
  room-id="contract-2026-01"
  auth-endpoint="/api/docsync-token"
  theme="auto"
  features="presence,threads,offline-p2p"
></doc-sync-editor>
```

- **Shadow DOM isolation**: Prevents host CSS collisions while exposing CSS custom properties (`--ds-accent`, `--ds-radius`, `--ds-font`) for brand theming.
- **Delegated auth boot**: Fetches short-lived Room JWTs from the host app's `auth-endpoint` (which calls `POST /v1/rooms/:roomId/authorize`) and passes a token refresh callback to `WebSocketTransport`.
- **Built-in UI slots**: Presence avatar bar, rich-text editor surface, anchor-bound comment sidebar (`/v1/rooms/:roomId/threads`), and online/offline P2P status badge.

### Channel Desk (Admin Console) Views

1. **Overview & Usage**: Real-time connections, MAR, ops, and storage quota gauges backed by `GET /v1/usage`.
2. **Room Inspector**: Active rooms, current `epoch` / `serverSeq`, connected actors, and snapshot download/restore.
3. **Auth & Keys**: Tenant API key issuance/revocation, zero-downtime JWT `kid` rotation, and CORS origin allowlists.
4. **Webhooks & Dead Letters**: Subscription management, `whsec_` signing secrets, and manual retry for `dead_letter` deliveries.
5. **Widget Studio**: Visual theme & feature toggles generating copy-paste embed snippets.

## 5. Platform Expansion Axes

1. **Multi-Modal Collaboration Domains**
   - **Whiteboard / Canvas**: Extend DocSync's `graphic` schema into an embeddable FigJam/Miro-style canvas widget.
   - **Collaborative Spreadsheets**: Integrate `SparseSheet` / `StructuralSheet` (S3) with `DocHub` for embeddable ERP/planning grids.
   - **Shared App State (`Client.data`)**: Lightweight real-time state sync for kanban boards, form builders, and live dashboards.
2. **AI Agent Collaboration Hub (MCP)**
   - External MCP agents authenticate with channel credentials to read bounded slices, attach anchored review comments, and submit owner-approved edit proposals.
3. **Write-Once Hybrid Deployment Topology**
   - Seamless portability across **Cloudflare Durable Objects** (`apps/cloudflare-worker`), **Docker + Postgres VPC** (`apps/cloud-server`), and **Offline/LAN WebRTC P2P** (`LocalPeerHost`) with zero frontend embed changes.
4. **Channel App Marketplace**
   - One-click integrations toggled per channel: Slack/Teams mention alerts, PDF/DOCX export, Google Drive/Notion sync, e-signature & approval workflows, and custom block plugins (charts, code, math, issue embeds).

---

## 6. AI-Agent-Native Collaborative SaaS Roadmap (Live Status)

### Phase 1 — Multi-Tenant SaaS & AI-Agent Core (Completed: PR #69–#75)
- [x] **Official Framework Host Starters**: Next.js App Router, React 19 + Vite, and Vue 3 + Vite starters with server-side `/api/docsync-token` Room JWT delegation (`examples/`).
- [x] **Channel Desk Console Upgrade**: Zero-dependency inline SVG usage time-series charts, Webhook Delivery JSON payload inspector, Stripe Customer Portal link (`POST /v1/billing/portal-session`), and live AI Operations & Kill-Switch panel.
- [x] **AI Track-Changes Proposals & Cooperative Section Leases**: Durable `PostgresProposalStore` (`/v1/rooms/:id/proposals` + `accept`/`reject`) and TTL soft-locks (`LeaseManager`, `409 lease_conflict`).
- [x] **AI Agent Runs, Metering & Mid-Stream Kill-Switch**: `PostgresAgentRunStore` tracking status, tokens, USD cost, and `POST /v1/rooms/:id/agent-runs/:runId/cancel` halting `AgentParticipant.streamInsert()` mid-stream.
- [x] **Hosted HTTP MCP Gateway (`POST /v1/mcp`)**: Zero-dependency JSON-RPC 2.0 MCP server exposing `docsync_read_context`, `docsync_propose_edit`, `docsync_acquire_lease`, `docsync_release_lease`, `docsync_create_thread`, and `docsync_list_runs`.
- [x] **Real PostgreSQL 16 Cold-Restart E2E & CI**: `.github/workflows/saas-ci.yml` verifying all 7 PostgreSQL stores across cold server restarts.

### Phase 2 — Real-Time Push, Autonomous LLM Runtime & Enterprise AI Guardrails (Completed: PR #76–#78)
- [x] **Real-Time Room Event Stream (SSE)**: `RoomEventBus` + `GET /v1/rooms/:id/events` pushing `proposal.*`, `lease.*`, `thread.*`, and `agent.run.*` updates directly to `<doc-sync-editor>` with zero polling.
- [x] **Zero-Dependency Multi-Provider LLM Runtime**: `createGeminiProvider`, `createOpenAiProvider`, `createAnthropicProvider`, and `createLocalFallbackProvider` powering `POST /v1/rooms/:id/ask-ai` and the inline **Ask AI** bar inside `<doc-sync-editor>`.
- [x] **Enterprise AI Guardrails & Governance**: Room JWT `agentPolicy` (`propose_only` stripping direct CRDT writes + `allowedSections` lease allowlist), per-tenant monthly AI USD budget caps (`402 ai_budget_exceeded`), and 1-click proposal revert (`POST /v1/rooms/:id/proposals/:id/revert`).

### Phase 3 — Multi-Pod Scale, Time-Travel, Edge 1:1 Parity & Headless DX (Completed: PR #80–#90)
- [x] **Multi-Pod Horizontal Scale-Out (`PostgresRoomEventBridge`)**: Zero-Redis PostgreSQL `LISTEN/NOTIFY` cross-pod SSE fan-out verified across 2 live cloud-server pods in `18.2ms` (PR #80).
- [x] **Document Version History & 1-Click Time-Travel Restore**: Durable `PostgresVersionStore`, `/v1/rooms/:id/versions` + `restore` API, and `<doc-sync-editor>` Snapshot & Versions drawer (PR #81).
- [x] **Cloudflare Durable Objects 1:1 AI/MCP/SSE Parity**: Full Proposals, Leases (`403`/`409`), Agent Runs + Kill-Switch, Versions, Hosted Edge `POST /v1/mcp`, and `ReadableStream` SSE inside `apps/cloudflare-worker` (PR #82, #89).
- [x] **Headless AI Collaboration SDK (`createDocSyncAiClient`) & Upgraded Host Starters**: Zero-dependency client for TipTap/ProseMirror/Slate/Lexical/React/Vue + `features="presence,threads,proposals"` across all official starters (PR #87).
- [x] **Multi-Client & Multi-Agent Load Benchmark**: `scripts/bench-saas-load.mjs` proving 100% CRDT convergence across 55 concurrent peers (`p95 80.89ms`), strict single-winner lease exclusivity across 100 races, and `2,059 proposals/sec` with `0.73ms` p95 SSE fan-out (PR #88).

### Phase 4 — Multi-Agent Pipelines, Multi-Modal Widgets, Production Durability & Public npm OIDC Release (Completed: PR #94–#97)
- [x] **Multi-Agent Orchestration Pipelines & Enterprise Audit Log Export**: `runAgentPipeline()` (`POST /v1/rooms/:id/agent-pipeline`) chaining Writer → Reviewer (→ optional Refiner) with Kill-Switch checks, RFC 4180 `formatAuditLogsCsv()` (`GET /v1/audit-logs?format=csv|json`), and Channel Desk `/desk` Pipeline & Audit Export controls (PR #94, Closes #91).
- [x] **Multi-Modal Embeddable Widgets**: Extended `@barocss/doc-sync-widget` with Shadow DOM `<doc-sync-canvas>` (whiteboard on `BUILTIN_GRAPHIC_SCHEMA` + live AI cursors + Ask AI brainstorming) and `<doc-sync-sheet>` (`SparseSheet` CRDT + live `=SUM`/`=AVG`/`=B2+C2` formulas + Ask AI forecast fill) plus `/demo` mode switcher (PR #95, Closes #92).
- [x] **Crash-Safe Node `FileStorageAdapter` & PostgreSQL Multi-Pod Single-Writer Advisory Locks**: Atomic `tmp → fsync → rename` filesystem adapter (`@barocss/doc-sync/node`) recovering from torn WAL lines & orphaned `.tmp` files, plus `pg_advisory_xact_lock(hashtext($1))` with monotonic `server_seq` checkpoint guards verified live across 2 pods on PostgreSQL 16.13 (PR #96, Closes #40).
- [x] **Public npm OIDC Trusted Publishing for `@barocss/doc-sync-widget`**: Promoted `@barocss/doc-sync-widget` to public release (`0.1.1`) verified end-to-end by `npm run check:packages`, `npm run check:release`, `npm run check:readmes`, and `.github/workflows/npm-release.yml` (PR #97, Closes #93).
