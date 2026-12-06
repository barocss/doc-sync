# DocSync Next.js App Router Starter

Embeds `<doc-sync-editor>` inside a Next.js App Router page using a server-side `POST /api/docsync-token` route handler to mint room-scoped HS256 JWTs.

## Run Locally

```bash
cp .env.example .env
npm install
npm run dev
```

Open `http://localhost:3000` in two tabs to verify real-time CRDT sync and anchor-bound comment threads.
