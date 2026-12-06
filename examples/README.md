# BaroCSS DocSync — Official Framework Host Starters

Ready-to-run host application templates showing the recommended **delegated Room JWT** architecture:

```
Browser (<doc-sync-editor>)
   │  POST /api/docsync-token { roomId, actor }
   ▼
Host Backend (Next.js Route Handler / Node Token Proxy)
   │  POST /v1/rooms/:roomId/authorize  (Authorization: Bearer $DOC_SYNC_API_KEY)
   ▼
DocSync Cloud Server (apps/cloud-server)
   │  Returns short-lived HS256 Room JWT -> Widget connects over WebSocket
```

## Available Starters

| Starter | Framework | Token Minting Route | Directory |
|---|---|---|---|
| **Next.js App Router** | Next.js 15 + React 19 | `app/api/docsync-token/route.ts` | [`nextjs-host/`](./nextjs-host) |
| **React + Vite** | React 19 + Vite 6 | `server/token-proxy.mjs` | [`react-host/`](./react-host) |
| **Vue 3 + Vite** | Vue 3.5 + Vite 6 | `server/token-proxy.mjs` | [`vue-host/`](./vue-host) |

## Quick Start (Any Starter)

1. Start DocSync Cloud Server locally (from repo root):
   ```bash
   PORT=8080 DOC_SYNC_JWT_SECRET=dev-secret \
   DOC_SYNC_API_KEYS='[{"key":"sk_admin_local_dev","tenantId":"acme","projectId":"main","admin":true}]' \
   node apps/cloud-server/src/index.ts
   ```
2. Enter a starter folder, copy `.env.example` to `.env`, install dependencies, and start:
   ```bash
   cd examples/nextjs-host   # or react-host / vue-host
   cp .env.example .env
   npm install
   npm run dev
   ```
3. Open two browser tabs side by side to test live CRDT co-editing, Rich-Text marks, presence avatars, and anchor-bound comment threads.
