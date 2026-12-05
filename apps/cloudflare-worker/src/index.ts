import type {Schema} from "../../../packages/doc-sync/src/crdt/schema.ts";
import {
    DurableHubStore,
    GuardError,
    MemoryThreadStore,
    QuotaEnforcer,
    TokenBucketRateLimiter,
    UsageMeter,
    WsRoomHandler,
    assertRole,
    createJwtAuthenticator,
    createStaticTokenAuthenticator,
    extractBearerToken,
    signRoomJwt,
} from "../../../packages/doc-sync/src/server/index.ts";
import type {
    AnchorRange,
    Authenticator,
    DocumentRole,
    PlanQuota,
    PlanTier,
    StaticTokenGrant,
    ThreadStatus,
    ThreadStore,
} from "../../../packages/doc-sync/src/server/index.ts";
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

export interface EdgeTenantApiKey {
    key: string;
    tenantId: string;
    projectId: string;
    admin?: boolean;
}

const VALID_ROLES = new Set<DocumentRole>(["read", "write", "admin"]);

function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"},
    });
}

function parseJson<T>(raw: string | undefined, label: string): T | undefined {
    if (!raw || !raw.trim()) return undefined;
    try {
        return JSON.parse(raw) as T;
    } catch {
        throw new Error(`${label} must be valid JSON`);
    }
}

function constantTimeEqual(a: string, b: string): boolean {
    const maxLen = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < maxLen; i += 1) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
    }
    return diff === 0;
}

function matchApiKey(authorization: string | null, keys: readonly EdgeTenantApiKey[]): EdgeTenantApiKey | null {
    const candidate = extractBearerToken(authorization ?? undefined);
    if (!candidate) return null;
    for (const entry of keys) {
        if (constantTimeEqual(candidate, entry.key)) return entry;
    }
    return null;
}

/**
 * Single-writer-per-room Cloudflare Durable Object hosting a `DurableHubStore`,
 * `WsRoomHandler`, `QuotaEnforcer`, and anchor-bound `ThreadStore`.
 */
export class DocSyncRoomDurableObject {
    readonly state: CfDurableObjectState;
    readonly storage: DurableObjectStorageAdapter;
    readonly store: DurableHubStore;
    readonly meter: UsageMeter;
    readonly quota?: QuotaEnforcer;
    readonly threads: ThreadStore;
    readonly handler: WsRoomHandler;
    private readonly authenticator?: Authenticator;

    constructor(state: CfDurableObjectState, env: Partial<CfWorkerEnv> = {}, schema: Schema = DEFAULT_WORKER_SCHEMA) {
        this.state = state;
        this.storage = new DurableObjectStorageAdapter(state.storage);
        const compactEvery = env.COMPACT_EVERY ? Number(env.COMPACT_EVERY) : 64;
        this.store = new DurableHubStore(this.storage, {compactEvery});
        this.meter = new UsageMeter();
        this.threads = new MemoryThreadStore();

        const plans = parseJson<Record<string, PlanTier | Partial<PlanQuota>>>(env.DOC_SYNC_PLANS, "DOC_SYNC_PLANS");
        this.quota = plans ? new QuotaEnforcer({plans, meter: this.meter}) : undefined;

        if (env.DOC_SYNC_JWT_SECRET) {
            this.authenticator = createJwtAuthenticator({
                secret: env.DOC_SYNC_JWT_SECRET,
                issuer: env.DOC_SYNC_JWT_ISSUER ?? "doc-sync-cloud",
            });
        } else {
            const grants = parseJson<StaticTokenGrant[]>(env.DOC_SYNC_TOKENS, "DOC_SYNC_TOKENS");
            if (grants && grants.length > 0) {
                this.authenticator = createStaticTokenAuthenticator(grants);
            }
        }

        this.handler = new WsRoomHandler({
            store: this.store,
            authenticator: this.authenticator,
            hubOptions: () => ({schema}),
            changeLimiter: new TokenBucketRateLimiter({capacity: 120, refillPerSec: 40}),
            presenceLimiter: new TokenBucketRateLimiter({capacity: 60, refillPerSec: 30}),
            meter: this.meter,
            quota: this.quota,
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
            return jsonResponse(200, {
                status: "ok",
                runtime: "cloudflare-durable-object",
                roomObjectId: this.state.id.toString(),
                connections: this.handler.connectionCount,
            });
        }

        const threadsListMatch = /^\/v1\/rooms\/([^/]+)\/threads$/.exec(url.pathname);
        const threadCommentMatch = /^\/v1\/rooms\/([^/]+)\/threads\/([^/]+)\/comments$/.exec(url.pathname);
        const threadPatchMatch = /^\/v1\/rooms\/([^/]+)\/threads\/([^/]+)$/.exec(url.pathname);
        if (threadsListMatch || threadCommentMatch || threadPatchMatch) {
            return this.handleThreadsHttp(request, url, threadsListMatch, threadCommentMatch, threadPatchMatch);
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

    private async handleThreadsHttp(
        request: Request,
        url: URL,
        threadsListMatch: RegExpExecArray | null,
        threadCommentMatch: RegExpExecArray | null,
        threadPatchMatch: RegExpExecArray | null,
    ): Promise<Response> {
        try {
            const roomId = decodeURIComponent((threadsListMatch ?? threadCommentMatch ?? threadPatchMatch)![1]);
            let actor: string | null = null;
            let scopedRoomId = roomId;
            let tenantId = "default";
            if (this.authenticator) {
                const auth = await this.authenticator.authenticate({
                    authorization: request.headers.get("authorization") ?? undefined,
                    docId: roomId,
                });
                if (!auth) {
                    return jsonResponse(401, {error: "unauthorized", message: "Valid room token required"});
                }
                assertRole(auth, "read");
                actor = auth.actor;
                scopedRoomId = auth.scopedDocId ?? roomId;
                tenantId = auth.tenantId ?? "default";
            }

            if (threadsListMatch && request.method === "GET") {
                const statusParam = url.searchParams.get("status");
                const status = statusParam === "open" || statusParam === "resolved" ? statusParam : undefined;
                const list = await this.threads.listThreads(scopedRoomId, {status});
                return jsonResponse(200, {threads: list});
            }

            if (threadsListMatch && request.method === "POST") {
                const body = (await request.json()) as Record<string, unknown>;
                if (this.quota) {
                    const existing = await this.threads.listThreads(scopedRoomId);
                    this.quota.assertThreadAllowed(tenantId, existing.length);
                }
                const resolvedActor = actor ?? (typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "anonymous");
                const thread = await this.threads.createThread({
                    roomId: scopedRoomId,
                    actor: resolvedActor,
                    body: typeof body.body === "string" ? body.body : "",
                    anchor: (body.anchor as AnchorRange | null | undefined) ?? null,
                });
                return jsonResponse(201, {thread});
            }

            if (threadCommentMatch && request.method === "POST") {
                const threadId = decodeURIComponent(threadCommentMatch[2]);
                const body = (await request.json()) as Record<string, unknown>;
                const resolvedActor = actor ?? (typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "anonymous");
                const comment = await this.threads.addComment({
                    roomId: scopedRoomId,
                    threadId,
                    actor: resolvedActor,
                    body: typeof body.body === "string" ? body.body : "",
                });
                return jsonResponse(201, {comment});
            }

            if (threadPatchMatch && request.method === "PATCH") {
                const threadId = decodeURIComponent(threadPatchMatch[2]);
                const body = (await request.json()) as Record<string, unknown>;
                if (body.status !== "open" && body.status !== "resolved") {
                    return jsonResponse(400, {error: "invalid_status", message: "status must be 'open' or 'resolved'"});
                }
                const resolvedActor = actor ?? (typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "anonymous");
                const thread = await this.threads.setThreadStatus(scopedRoomId, threadId, resolvedActor, body.status as ThreadStatus);
                return jsonResponse(200, {thread});
            }

            return jsonResponse(405, {error: "method_not_allowed"});
        } catch (error) {
            if (error instanceof GuardError) {
                return jsonResponse(error.status, {error: error.code, message: error.message});
            }
            return jsonResponse(400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
        }
    }
}

/** Extract room ID from `/ws?room=<id>`, `/rooms/<id>/ws`, `/rooms/<id>/healthz`, or `/v1/rooms/<id>/threads*`. */
export function resolveRoomIdFromUrl(url: URL): string | null {
    const queryRoom = url.searchParams.get("room")?.trim();
    if (queryRoom) return queryRoom;
    const roomMatch = /^\/rooms\/([^/]+)\/(?:ws|healthz)$/.exec(url.pathname);
    if (roomMatch) return decodeURIComponent(roomMatch[1]);
    const threadsMatch = /^\/v1\/rooms\/([^/]+)\/threads(?:\/.*)?$/.exec(url.pathname);
    return threadsMatch ? decodeURIComponent(threadsMatch[1]) : null;
}

export default {
    async fetch(request: Request, env: CfWorkerEnv): Promise<Response> {
        const url = new URL(request.url);

        if (request.method === "GET" && url.pathname === "/healthz") {
            return jsonResponse(200, {status: "ok", runtime: "cloudflare-workers"});
        }

        const authMatch = /^\/v1\/rooms\/([^/]+)\/authorize$/.exec(url.pathname);
        if (request.method === "POST" && authMatch) {
            if (!env.DOC_SYNC_JWT_SECRET) {
                return jsonResponse(503, {error: "jwt_not_configured", message: "DOC_SYNC_JWT_SECRET is not configured"});
            }
            const apiKeys = parseJson<EdgeTenantApiKey[]>(env.DOC_SYNC_API_KEYS, "DOC_SYNC_API_KEYS") ?? [];
            const apiKey = matchApiKey(request.headers.get("authorization"), apiKeys);
            if (!apiKey) {
                return jsonResponse(401, {error: "unauthorized", message: "Valid tenant API key required"});
            }
            const roomId = decodeURIComponent(authMatch[1]);
            const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
            if (!body || typeof body.actor !== "string" || !body.actor.trim()) {
                return jsonResponse(400, {error: "invalid_actor", message: "actor must be a non-empty string"});
            }
            const rawRoles = body.roles ?? ["read", "write"];
            if (!Array.isArray(rawRoles) || rawRoles.length === 0 || rawRoles.some(r => typeof r !== "string" || !VALID_ROLES.has(r as DocumentRole))) {
                return jsonResponse(400, {error: "invalid_roles", message: "roles must be a non-empty array of read|write|admin"});
            }
            const ttlSec = body.ttlSec === undefined ? 900 : Number(body.ttlSec);
            if (!Number.isSafeInteger(ttlSec) || ttlSec < 60 || ttlSec > 3600) {
                return jsonResponse(400, {error: "invalid_ttl", message: "ttlSec must be an integer between 60 and 3600"});
            }

            const signed = await signRoomJwt({
                secret: env.DOC_SYNC_JWT_SECRET,
                issuer: env.DOC_SYNC_JWT_ISSUER ?? "doc-sync-cloud",
                actor: body.actor.trim(),
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                roomId,
                roles: rawRoles as DocumentRole[],
                ttlSec,
            });
            return jsonResponse(200, {
                token: signed.token,
                expiresAt: signed.claims.exp,
                scopedRoomId: signed.scopedDocId,
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                roomId,
                actor: signed.claims.sub,
                roles: signed.claims.roles,
            });
        }

        const roomId = resolveRoomIdFromUrl(url);
        if (!roomId) {
            return jsonResponse(400, {error: "missing_room", hint: "Connect to /ws?room=<roomId> or /rooms/<roomId>/ws"});
        }

        const id = env.DOC_SYNC_ROOMS.idFromName(roomId);
        const stub = env.DOC_SYNC_ROOMS.get(id);
        return stub.fetch(request);
    },
};
