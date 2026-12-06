# DocSync React + Vite Starter

Embeds `<doc-sync-editor>` in a React + Vite app backed by a zero-dependency Node token proxy (`POST /api/docsync-token`).

## Run Locally

```bash
cp .env.example .env
npm install
npm run dev:token   # terminal 1: http://127.0.0.1:4010/api/docsync-token
npm run dev:web     # terminal 2: http://localhost:5173
```
