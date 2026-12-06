# DocSync Vue 3 + Vite Starter

Embeds `<doc-sync-editor>` in a Vue 3 + Vite app (configured with `isCustomElement`) backed by a zero-dependency Node token proxy (`POST /api/docsync-token`).

## Run Locally

```bash
cp .env.example .env
npm install
npm run dev:token   # terminal 1: http://127.0.0.1:4011/api/docsync-token
npm run dev:web     # terminal 2: http://localhost:5174
```
