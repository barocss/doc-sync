import {createServer} from "node:http";
import type {IncomingMessage, Server, ServerResponse} from "node:http";
import {readFile} from "node:fs/promises";
import {extname, normalize, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import type {Schema} from "../../../packages/doc-sync/src/crdt/schema.ts";
import {
    DurableHubStore,
    MemoryStorageAdapter,
    PostgresStorageAdapter,
    TokenBucketRateLimiter,
    WsRoomHandler,
    createStaticTokenAuthenticator,
} from "../../../packages/doc-sync/src/server/index.ts";
import type {
    Authenticator,
    SqlExecutor,
    StaticTokenGrant,
    StorageAdapter,
} from "../../../packages/doc-sync/src/server/index.ts";
import {upgradeToMessageSocket} from "./ws-upgrade.ts";

export const DEFAULT_CLOUD_SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

export interface CloudServerOptions {
    /** Optional Postgres connection URL. When omitted, falls back to MemoryStorageAdapter. */
    databaseUrl?: string;
    /** Optional custom StorageAdapter (overrides databaseUrl / MemoryStorageAdapter). */
    storage?: StorageAdapter;
    /** Optional static token grants for auth. When omitted, rooms allow open read/write testing. */
    tokens?: readonly StaticTokenGrant[];
    /** Optional custom Authenticator (overrides tokens). */
    authenticator?: Authenticator;
    /** Automatic checkpoint compaction interval (default: 64). */
    compactEvery?: number;
    /** Schema applied to rooms opened by this server. */
    schema?: Schema;
}

export interface CloudServerHandle {
    readonly server: Server;
    readonly store: DurableHubStore;
    readonly handler: WsRoomHandler;
    readonly storageKind: "postgres" | "memory" | "custom";
    listen(port?: number, host?: string): Promise<{port: number; host: string; url: string; wsUrl: string}>;
    close(): Promise<void>;
}

const PKG_DIST_DIR = resolve(fileURLToPath(new URL("../../../packages/doc-sync/dist", import.meta.url)));

const MIME_TYPES: Record<string, string> = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".map": "application/json; charset=utf-8",
};

/** Dynamically connect to Postgres using `pg` only when `DATABASE_URL` is configured. */
async function createPostgresExecutor(databaseUrl: string): Promise<{sql: SqlExecutor; close: () => Promise<void>}> {
    let pgModule: unknown;
    try {
        const pkgName = "pg";
        pgModule = await import(pkgName);
    } catch (error) {
        throw new Error(
            `DATABASE_URL is set, but the "pg" package is not installed. Install it with "npm install pg". (${error instanceof Error ? error.message : String(error)})`,
        );
    }
    const PoolCtor = (pgModule as {Pool?: new (cfg: {connectionString: string}) => PgPoolLike; default?: {Pool?: new (cfg: {connectionString: string}) => PgPoolLike}}).Pool
        ?? (pgModule as {default?: {Pool?: new (cfg: {connectionString: string}) => PgPoolLike}}).default?.Pool;
    if (typeof PoolCtor !== "function") {
        throw new Error('Loaded "pg" module does not export Pool');
    }

    const pool = new PoolCtor({connectionString: databaseUrl});
    const sql: SqlExecutor = {
        async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
            const result = await pool.query(text, params ? [...params] : undefined);
            return {rows: result.rows as Row[]};
        },
        async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const tx: SqlExecutor = {
                    async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
                        const res = await client.query(text, params ? [...params] : undefined);
                        return {rows: res.rows as Row[]};
                    },
                };
                const out = await fn(tx);
                await client.query("COMMIT");
                return out;
            } catch (err) {
                try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
                throw err;
            } finally {
                client.release();
            }
        },
    };

    return {
        sql,
        close: () => pool.end(),
    };
}

interface PgClientLike {
    query(text: string, params?: unknown[]): Promise<{rows: unknown[]}>;
    release(): void;
}

interface PgPoolLike {
    query(text: string, params?: unknown[]): Promise<{rows: unknown[]}>;
    connect(): Promise<PgClientLike>;
    end(): Promise<void>;
}

/** Create the deployable DocSync Cloud HTTP + WebSocket server. */
export async function createCloudServer(options: CloudServerOptions = {}): Promise<CloudServerHandle> {
    const startedAt = Date.now();
    const schema = options.schema ?? DEFAULT_CLOUD_SCHEMA;
    let storage: StorageAdapter;
    let storageKind: "postgres" | "memory" | "custom";
    let closePool: (() => Promise<void>) | null = null;

    if (options.storage) {
        storage = options.storage;
        storageKind = "custom";
    } else if (options.databaseUrl) {
        const pg = await createPostgresExecutor(options.databaseUrl);
        closePool = pg.close;
        const pgAdapter = new PostgresStorageAdapter({sql: pg.sql});
        await pgAdapter.ensureSchema();
        storage = pgAdapter;
        storageKind = "postgres";
    } else {
        storage = new MemoryStorageAdapter();
        storageKind = "memory";
    }

    const store = new DurableHubStore(storage, {compactEvery: options.compactEvery ?? 64});
    const authenticator: Authenticator | undefined = options.authenticator
        ?? (options.tokens && options.tokens.length > 0 ? createStaticTokenAuthenticator(options.tokens) : undefined);

    const handler = new WsRoomHandler({
        store,
        authenticator,
        hubOptions: () => ({schema}),
        changeLimiter: new TokenBucketRateLimiter({capacity: 120, refillPerSec: 40}),
        presenceLimiter: new TokenBucketRateLimiter({capacity: 60, refillPerSec: 30}),
    });

    const server = createServer((req, res) => {
        void handleHttp(req, res, {handler, storageKind, startedAt, authEnabled: Boolean(authenticator)});
    });

    server.on("upgrade", (req, socket, head) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname !== "/ws") {
            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }
        const ws = upgradeToMessageSocket(req, socket, head);
        if (ws) {
            handler.attach(ws);
        }
    });

    return {
        server,
        store,
        handler,
        storageKind,
        async listen(port = 8080, host = "0.0.0.0") {
            await new Promise<void>((resolveListen, rejectListen) => {
                server.once("error", rejectListen);
                server.listen(port, host, () => {
                    server.off("error", rejectListen);
                    resolveListen();
                });
            });
            const address = server.address();
            const boundPort = typeof address === "object" && address ? address.port : port;
            const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
            return {
                port: boundPort,
                host,
                url: `http://${displayHost}:${boundPort}`,
                wsUrl: `ws://${displayHost}:${boundPort}/ws`,
            };
        },
        async close() {
            await new Promise<void>(resolveClose => server.close(() => resolveClose()));
            if (closePool) await closePool();
        },
    };
}

async function handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: {handler: WsRoomHandler; storageKind: string; startedAt: number; authEnabled: boolean},
): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && url.pathname === "/healthz") {
        res.writeHead(200, {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"});
        res.end(JSON.stringify({
            status: "ok",
            storage: ctx.storageKind,
            authEnabled: ctx.authEnabled,
            connections: ctx.handler.connectionCount,
            uptimeSec: Math.floor((Date.now() - ctx.startedAt) / 1000),
        }));
        return;
    }

    if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "no-store"});
        res.end(renderPlaygroundHtml(ctx.storageKind, ctx.authEnabled));
        return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/pkg/")) {
        const relPath = normalize(url.pathname.slice("/pkg/".length)).replace(/^(\.\.(\/|\\|$))+/, "");
        const target = resolve(PKG_DIST_DIR, relPath);
        if (!target.startsWith(PKG_DIST_DIR)) {
            res.writeHead(403);
            res.end("Forbidden");
            return;
        }
        try {
            const content = await readFile(target);
            const mime = MIME_TYPES[extname(target)] ?? "application/octet-stream";
            res.writeHead(200, {"content-type": mime, "cache-control": "no-cache"});
            res.end(content);
        } catch {
            res.writeHead(404);
            res.end("Not found");
        }
        return;
    }

    res.writeHead(404, {"content-type": "application/json; charset=utf-8"});
    res.end(JSON.stringify({error: "not_found"}));
}

function renderPlaygroundHtml(storageKind: string, authEnabled: boolean): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DocSync Cloud — Live WebSocket Test</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 780px; margin: 32px auto; padding: 0 20px; line-height: 1.5; }
    header { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 16px; }
    .pill { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: #e8eefc; color: #1a47a8; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    input { padding: 8px 10px; border: 1px solid #999; border-radius: 8px; font-size: 14px; }
    button { padding: 8px 14px; border: none; border-radius: 8px; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
    textarea { width: 100%; min-height: 220px; padding: 14px; border-radius: 10px; border: 1px solid #999; font: 15px/1.6 ui-monospace, monospace; box-sizing: border-box; }
    #log { font-size: 12px; color: #666; margin-top: 10px; }
  </style>
</head>
<body>
  <header>
    <h1 style="margin:0;font-size:20px;">DocSync Cloud Test</h1>
    <div>
      <span class="pill">storage: ${storageKind}</span>
      <span class="pill">auth: ${authEnabled ? "required" : "open"}</span>
      <span id="status" class="pill">disconnected</span>
    </div>
  </header>

  <div class="row">
    <input id="room" placeholder="room id" />
    <input id="actor" placeholder="actor id" />
    <input id="token" placeholder="token (optional)" />
    <button id="connectBtn">Connect</button>
  </div>

  <textarea id="editor" placeholder="Connect and start typing across multiple tabs or devices..."></textarea>
  <div id="log">Open this same URL in another tab or device with the same room ID to test live CRDT sync.</div>

  <script type="module">
    import {Client} from "/pkg/client/index.js";
    import {WebSocketTransport} from "/pkg/sync/index.js";

    const schema = {
      root: "document",
      marks: ["bold", "italic"],
      nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
      },
    };

    const params = new URLSearchParams(location.search);
    const roomEl = document.getElementById("room");
    const actorEl = document.getElementById("actor");
    const tokenEl = document.getElementById("token");
    const editorEl = document.getElementById("editor");
    const statusEl = document.getElementById("status");
    const logEl = document.getElementById("log");

    roomEl.value = params.get("room") || "demo-room";
    actorEl.value = params.get("actor") || ("user-" + Math.random().toString(36).slice(2, 6));
    tokenEl.value = params.get("token") || "";

    let client = null;
    let applyingRemote = false;

    function readText(c) {
      const run = c.model().children?.[0]?.runs?.[0];
      return run && "text" in run ? run.text : "";
    }

    function connect() {
      if (client) { client.disconnect(); client = null; }
      const docId = roomEl.value.trim() || "demo-room";
      const actor = actorEl.value.trim() || "anon";
      const token = tokenEl.value.trim() || undefined;
      const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
      const transport = new WebSocketTransport({
        url: wsProto + "//" + location.host + "/ws",
        docId,
        actor,
        token,
        onError: err => { logEl.textContent = "Server error: " + err.code + " (" + err.status + ") " + err.message; },
      });

      client = new Client({schema, actor, transport});
      client.on("change", () => {
        const next = readText(client);
        if (editorEl.value !== next) {
          applyingRemote = true;
          const pos = editorEl.selectionStart;
          editorEl.value = next;
          editorEl.setSelectionRange(pos, pos);
          applyingRemote = false;
        }
        statusEl.textContent = "synced (" + next.length + " chars)";
      });
      client.connect();
      statusEl.textContent = "connecting...";
      logEl.textContent = "Connected to room " + docId + " as " + actor;
    }

    editorEl.addEventListener("input", () => {
      if (!client || applyingRemote) return;
      const prev = readText(client);
      const next = editorEl.value;
      if (prev === next) return;
      let start = 0;
      while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
      let endPrev = prev.length;
      let endNext = next.length;
      while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
        endPrev--;
        endNext--;
      }
      const ops = [];
      if (endPrev > start) ops.push({op: "delete", at: [0, start], count: endPrev - start});
      if (endNext > start) ops.push({op: "insert", at: [0, start], content: next.slice(start, endNext)});
      if (ops.length > 0) client.edit(ops);
    });

    document.getElementById("connectBtn").addEventListener("click", connect);
    connect();
  </script>
</body>
</html>`;
}
