# Deploying DocSync Cloud Server

`apps/cloud-server` packages `WsRoomHandler`, `DurableHubStore`, and
`PostgresStorageAdapter` into a single standard Docker container
(`apps/cloud-server/Dockerfile`). The same image runs unchanged on **Fly.io**,
**Railway**, **Render**, **Google Cloud Run**, and **AWS ECS**.

## Container contract and environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP and WebSocket (`/ws`) listening port |
| `HOST` | `0.0.0.0` | Network interface to bind |
| `DATABASE_URL` | _(unset)_ | Postgres connection URL. Enables `PostgresStorageAdapter` with automatic table creation (`ensureSchema()`); when unset, uses in-memory storage. |
| `DOC_SYNC_TOKENS` | _(unset)_ | Optional JSON array of `StaticTokenGrant` objects to enforce room authentication and `read`/`write` roles. |
| `COMPACT_EVERY` | `64` | WAL records appended between automatic transactional checkpoints. |

### Built-in endpoints

- `GET /healthz` — JSON readiness probe (`status`, `storage`, `authEnabled`, `connections`, `uptimeSec`).
- `GET /` — Built-in multi-tab browser collaborative test playground.
- `GET /ws` — RFC 6455 WebSocket endpoint handled by `WsRoomHandler`.

## Local verification (Node 22 or Docker)

```sh
# Direct on Node.js 22.18+
npm run build
node apps/cloud-server/src/index.ts

# Or via Docker from the repository root
docker build -f apps/cloud-server/Dockerfile -t doc-sync-cloud .
docker run --rm -p 8080:8080 doc-sync-cloud
```

Open `http://127.0.0.1:8080/?room=demo-room` in two browser tabs to confirm live
CRDT synchronization over WebSocket.

## 1. Fly.io (`apps/cloud-server/fly.toml`)

Fly.io supports long-lived WebSocket connections, Tokyo (`nrt`) placement, and
room-affinity routing via `fly-replay`.

```sh
fly launch --config apps/cloud-server/fly.toml --dockerfile apps/cloud-server/Dockerfile --copy-config
fly deploy --config apps/cloud-server/fly.toml --dockerfile apps/cloud-server/Dockerfile
```

Attach a Fly Postgres or Neon database by configuring `DATABASE_URL` in your
Fly.io app environment variables.

## 2. Railway (`apps/cloud-server/railway.json`)

1. Create a new Railway project and connect the `barocss/doc-sync` repository.
2. Point **Config File Path** to `apps/cloud-server/railway.json` (or set
   **Dockerfile Path** to `apps/cloud-server/Dockerfile` and **Healthcheck Path**
   to `/healthz`).
3. Optionally add Railway's managed PostgreSQL service so `DATABASE_URL` is
   injected automatically.

## 3. Render (`apps/cloud-server/render.yaml`)

1. In Render, choose **New + -> Blueprint** and select this repository.
2. Select `apps/cloud-server/render.yaml` as the Blueprint file.
3. Supply `DATABASE_URL` (Render Postgres or Neon) and optional
   `DOC_SYNC_TOKENS` in the Render dashboard when prompted.

## 4. Google Cloud Run

Cloud Run runs the same container image directly. Enable session affinity and
increase the request timeout for WebSocket sessions (up to 3,600 seconds):

```sh
gcloud builds submit \
  --tag REGION-docker.pkg.dev/PROJECT_ID/doc-sync/cloud-server:latest \
  --file apps/cloud-server/Dockerfile .

gcloud run deploy doc-sync-cloud \
  --image REGION-docker.pkg.dev/PROJECT_ID/doc-sync/cloud-server:latest \
  --region asia-northeast3 \
  --port 8080 \
  --timeout 3600 \
  --session-affinity \
  --max-instances 1
```

> Keep `--max-instances 1` while running without a cross-instance room router so
> all peers in the same room hit the same active `DocHub`.

## 5. AWS ECS (Fargate + ALB)

1. Build and push the image from `apps/cloud-server/Dockerfile` to your Amazon
   ECR repository.
2. Create an ECS Fargate Task Definition exposing container port `8080` with
   `DATABASE_URL` and `DOC_SYNC_TOKENS` configured in the task environment.
3. Attach an Application Load Balancer (ALB) Target Group:
   - **Health check path**: `/healthz`
   - **Idle timeout**: increase ALB idle timeout (e.g. `300` to `3600` seconds)
     for long-lived WebSockets.
   - **Desired count**: start with `1` task per shard until horizontal room
     routing (Consistent Hashing / Redis PubSub or Cloudflare Durable Objects)
     is enabled.

## Scaling beyond a single instance

`DocHub` assumes a **single active writer per `docId`**. Start with one
instance backed by Postgres (`DATABASE_URL`) for early production and testing.
When scaling horizontally across multiple instances, ensure every WebSocket
connection for a given `docId` routes to the same worker (via consistent
hashing, `fly-replay`, or a Cloudflare Durable Objects worker adapter).
