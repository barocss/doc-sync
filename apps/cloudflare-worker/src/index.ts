import type {Schema} from "../../../packages/doc-sync/src/crdt/schema.ts";
import {
    DurableHubStore,
    TokenBucketRateLimiter,
    WsRoomHandler,
    createStaticTokenAuthenticator,
} from "../../../packages/doc-sync/src/server/index.ts";
import type {Authenticator, StaticTokenGrant} from "../../../packages/doc-sync/src/server/index.ts";
import {CfWebSocketAdapter} from "./cf-socket.ts";
import {DurableObjectStorageAdapter} from "./do-storage.ts";
import type {CfDurableObjectState, CfWebSocket, CfWorkerEnv} from "./cf-types.ts";

export const DEFAULT_WORKER_SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function parseTokens(raw: string | undefined): StaticTokenGrant[] | undefined {
    if (!raw || !raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
        throw new Error("DOC_SYNC_TOKENS must be a JSON array of StaticTokenGrant objects");
    }
    return parsed as StaticTokenGrant[];
}

/**
 * Single-writer-per-room Cloudflare Durable Object hosting a `DurableHubStore`
 * and `WsRoomHandler` backed by co-located Durable Object transactional storage.
 */
export class DocSyncRoomDurableObject {
    readonly state: CfDurableObjectState;
    readonly storage: DurableObjectStorageAdapter;
    readonly store: DurableHubStore;
    readonly handler: WsRoomHandler;

    constructor(state: CfDurableObjectState, env: Partial<CfWorkerEnv> = {}, schema: Schema = DEFAULT_WORKER_SCHEMA) {
        this.state = state;
        this.storage = new DurableObjectStorageAdapter(state.storage);
        const compactEvery = env.COMPACT_EVERY ? Number(env.COMPACT_EVERY) : 64;
        this.store = new DurableHubStore(this.storage, {compactEvery});

        const grants = parseTokens(env.DOC_SYNC_TOKENS);
        const authenticator: Authenticator | undefined = grants && grants.length > 0
            ? createStaticTokenAuthenticator(grants)
            : undefined;

        this.handler = new WsRoomHandler({
            store: this.store,
            authenticator,
            hubOptions: () => ({schema}),
            changeLimiter: new TokenBucketRateLimiter({capacity: 120, refillPerSec: 40}),
            presenceLimiter: new TokenBucketRateLimiter({capacity: 60, refillPerSec: 30}),
        });
    }

    /** Attach a server-side Cloudflare WebSocket directly (useful for both Workers runtime and unit tests). */
    acceptWebSocket(serverSocket: CfWebSocket): () => void {
        serverSocket.accept();
        return this.handler.attach(new CfWebSocketAdapter(serverSocket));
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname.endsWith("/healthz")) {
            return new Response(
                JSON.stringify({
                    status: "ok",
                    runtime: "cloudflare-durable-object",
                    roomObjectId: this.state.id.toString(),
                    connections: this.handler.connectionCount,
                }),
                {status: 200, headers: {"content-type": "application/json; charset=utf-8"}},
            );
        }

        const upgrade = request.headers.get("upgrade");
        if (!upgrade || upgrade.toLowerCase() !== "websocket") {
            return new Response("Expected WebSocket upgrade", {status: 426});
        }

        const WebSocketPairCtor = (globalThis as unknown as {
            WebSocketPair?: new () => {0: CfWebSocket; 1: CfWebSocket};
        }).WebSocketPair;
        if (typeof WebSocketPairCtor !== "function") {
            return new Response("WebSocketPair is only available in Cloudflare Workers runtime", {status: 500});
        }

        const pair = new WebSocketPairCtor();
        const client = pair[0];
        const server = pair[1];
        this.acceptWebSocket(server);

        return new Response(null, {
            status: 101,
            webSocket: client,
        } as ResponseInit & {webSocket: CfWebSocket});
    }
}

/** Extract room ID from `/ws?room=<id>` or `/rooms/<id>/ws` or `/rooms/<id>/healthz`. */
export function resolveRoomIdFromUrl(url: URL): string | null {
    const queryRoom = url.searchParams.get("room")?.trim();
    if (queryRoom) return queryRoom;
    const match = /^\/rooms\/([^/]+)\/(?:ws|healthz)$/.exec(url.pathname);
    return match ? decodeURIComponent(match[1]) : null;
}

export default {
    async fetch(request: Request, env: CfWorkerEnv): Promise<Response> {
        const url = new URL(request.url);

        if (request.method === "GET" && url.pathname === "/healthz") {
            return new Response(
                JSON.stringify({status: "ok", runtime: "cloudflare-workers"}),
                {status: 200, headers: {"content-type": "application/json; charset=utf-8"}},
            );
        }

        const roomId = resolveRoomIdFromUrl(url);
        if (!roomId) {
            return new Response(
                JSON.stringify({error: "missing_room", hint: "Connect to /ws?room=<roomId> or /rooms/<roomId>/ws"}),
                {status: 400, headers: {"content-type": "application/json; charset=utf-8"}},
            );
        }

        const id = env.DOC_SYNC_ROOMS.idFromName(roomId);
        const stub = env.DOC_SYNC_ROOMS.get(id);
        return stub.fetch(request);
    },
};
