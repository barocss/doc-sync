import type {Schema} from "../../../packages/doc-sync/src/crdt/schema.ts";
import {
    DurableHubStore,
    GuardError,
    LeaseConflictError,
    LeaseManager,
    MemoryAgentRunStore,
    MemoryProposalStore,
    MemoryThreadStore,
    MemoryVersionStore,
    QuotaEnforcer,
    TokenBucketRateLimiter,
    UsageMeter,
    WsRoomHandler,
    assertRole,
    createJwtAuthenticator,
    createStaticTokenAuthenticator,
    extractBearerToken,
    signRoomJwt,
    summarizeAgentRuns,
} from "../../../packages/doc-sync/src/server/index.ts";
import type {
    AgentPolicy,
    AgentRunStatus,
    AgentRunStore,
    AnchorRange,
    Authenticator,
    DocumentRole,
    PlanQuota,
    PlanTier,
    ProposalOperation,
    ProposalStatus,
    ProposalStore,
    StaticTokenGrant,
    ThreadStatus,
    ThreadStore,
    VersionStore,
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
    readonly proposals: ProposalStore;
    readonly leases: LeaseManager;
    readonly agentRuns: AgentRunStore;
    readonly versions: VersionStore;
    readonly handler: WsRoomHandler;
    private readonly authenticator?: Authenticator;

    constructor(state: CfDurableObjectState, env: Partial<CfWorkerEnv> = {}, schema: Schema = DEFAULT_WORKER_SCHEMA) {
        this.state = state;
        this.storage = new DurableObjectStorageAdapter(state.storage);
        const compactEvery = env.COMPACT_EVERY ? Number(env.COMPACT_EVERY) : 64;
        this.store = new DurableHubStore(this.storage, {compactEvery});
        this.meter = new UsageMeter();
        this.threads = new MemoryThreadStore();
        this.proposals = new MemoryProposalStore();
        this.leases = new LeaseManager();
        this.agentRuns = new MemoryAgentRunStore();
        this.versions = new MemoryVersionStore();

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

        if (/^\/v1\/rooms\/([^/]+)\/(?:proposals|leases|agent-runs|versions)(?:\/.*)?$/.test(url.pathname)) {
            return this.handleAiRoomHttp(request, url);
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

    private async handleAiRoomHttp(request: Request, url: URL): Promise<Response> {
        try {
            const roomMatch = /^\/v1\/rooms\/([^/]+)\//.exec(url.pathname);
            if (!roomMatch) return jsonResponse(404, {error: "not_found"});
            const roomId = decodeURIComponent(roomMatch[1]);

            let actor: string | null = null;
            let scopedRoomId = roomId;
            let tenantId = "default";
            let projectId = "default";
            let agentPolicy: AgentPolicy | undefined;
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
                projectId = auth.projectId ?? "default";
                agentPolicy = auth.agentPolicy;
            }

            // Proposals: GET/POST /v1/rooms/:id/proposals & POST .../proposals/:pid/(accept|reject|revert)
            const propsList = /^\/v1\/rooms\/[^/]+\/proposals$/.exec(url.pathname);
            const propDecision = /^\/v1\/rooms\/[^/]+\/proposals\/([^/]+)\/(accept|reject|revert)$/.exec(url.pathname);
            if (propsList && request.method === "GET") {
                const status = url.searchParams.get("status") as ProposalStatus | null;
                const proposals = await this.proposals.listProposals(scopedRoomId, {status: status ?? undefined});
                return jsonResponse(200, {proposals});
            }
            if (propsList && request.method === "POST") {
                const body = (await request.json()) as Record<string, unknown>;
                if (typeof body.proposedText !== "string") {
                    return jsonResponse(400, {error: "invalid_proposed_text", message: "proposedText must be a string"});
                }
                const proposal = await this.proposals.createProposal({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    agentId: actor ?? (typeof body.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "ai-agent"),
                    model: typeof body.model === "string" ? body.model : null,
                    runId: typeof body.runId === "string" ? body.runId : null,
                    operation: body.operation as ProposalOperation | undefined,
                    originalText: typeof body.originalText === "string" ? body.originalText : "",
                    proposedText: body.proposedText,
                    rationale: typeof body.rationale === "string" ? body.rationale : "",
                    confidence: typeof body.confidence === "number" ? body.confidence : null,
                });
                return jsonResponse(201, {proposal});
            }
            if (propDecision && request.method === "POST") {
                const proposalId = decodeURIComponent(propDecision[1]);
                const action = propDecision[2];
                const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
                const reviewer = actor ?? (typeof body.reviewer === "string" ? body.reviewer : "reviewer");
                const note = typeof body.note === "string" ? body.note : null;
                if (action === "revert") {
                    const proposal = await this.proposals.revertProposal(scopedRoomId, proposalId, {reviewer, note});
                    return jsonResponse(200, {proposal, revertPatch: {removeText: proposal.proposedText, restoreText: proposal.originalText}});
                }
                const proposal = await this.proposals.reviewProposal(scopedRoomId, proposalId, action === "accept" ? "accepted" : "rejected", {reviewer, note});
                return jsonResponse(200, {proposal});
            }

            // Cooperative Section Leases: GET/POST /v1/rooms/:id/leases & DELETE .../leases/:lid
            const leasesList = /^\/v1\/rooms\/[^/]+\/leases$/.exec(url.pathname);
            const leaseIdMatch = /^\/v1\/rooms\/[^/]+\/leases\/([^/]+)$/.exec(url.pathname);
            if (leasesList && request.method === "GET") {
                return jsonResponse(200, {leases: this.leases.list({roomId: scopedRoomId})});
            }
            if (leasesList && request.method === "POST") {
                const body = (await request.json()) as Record<string, unknown>;
                const sectionId = typeof body.sectionId === "string" ? body.sectionId.trim() : "";
                if (!sectionId) return jsonResponse(400, {error: "invalid_section_id", message: "sectionId is required"});
                if (agentPolicy?.allowedSections && !agentPolicy.allowedSections.includes(sectionId)) {
                    return jsonResponse(403, {error: "section_not_allowed", message: `Section "${sectionId}" is not allowed by agentPolicy`});
                }
                const lease = this.leases.acquire({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    sectionId,
                    holder: actor ?? (typeof body.holder === "string" ? body.holder : "ai-agent"),
                    intent: typeof body.intent === "string" ? body.intent : "editing",
                    ttlSec: body.ttlSec === undefined ? 30 : Number(body.ttlSec),
                });
                return jsonResponse(201, {lease});
            }
            if (leaseIdMatch && request.method === "DELETE") {
                const leaseId = decodeURIComponent(leaseIdMatch[1]);
                const released = this.leases.release(scopedRoomId, leaseId, actor ?? undefined);
                if (!released) return jsonResponse(404, {error: "lease_not_found"});
                return jsonResponse(200, {released: true, leaseId});
            }

            // Agent Runs & Kill-Switch: GET/POST /v1/rooms/:id/agent-runs, PATCH .../:runId, POST .../:runId/cancel
            const runsList = /^\/v1\/rooms\/[^/]+\/agent-runs$/.exec(url.pathname);
            const runIdMatch = /^\/v1\/rooms\/[^/]+\/agent-runs\/([^/]+)$/.exec(url.pathname);
            const runCancel = /^\/v1\/rooms\/[^/]+\/agent-runs\/([^/]+)\/cancel$/.exec(url.pathname);
            if (runsList && request.method === "GET") {
                const runs = await this.agentRuns.listRuns({roomId: scopedRoomId});
                return jsonResponse(200, {runs, summary: summarizeAgentRuns(runs)});
            }
            if (runsList && request.method === "POST") {
                if (this.quota) {
                    const prior = await this.agentRuns.listRuns({tenantId});
                    this.quota.assertAiBudgetAllowed(tenantId, summarizeAgentRuns(prior).totalCostUsd);
                }
                const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
                const run = await this.agentRuns.startRun({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    agentId: actor ?? (typeof body.agentId === "string" ? body.agentId : "ai-agent"),
                    model: typeof body.model === "string" ? body.model : "default-llm",
                    task: typeof body.task === "string" ? body.task : "",
                });
                return jsonResponse(201, {run});
            }
            if (runIdMatch && request.method === "PATCH") {
                const runId = decodeURIComponent(runIdMatch[1]);
                const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
                const run = await this.agentRuns.updateRun(scopedRoomId, runId, {
                    status: body.status as AgentRunStatus | undefined,
                    promptTokens: typeof body.promptTokens === "number" ? body.promptTokens : undefined,
                    completionTokens: typeof body.completionTokens === "number" ? body.completionTokens : undefined,
                    costUsd: typeof body.costUsd === "number" ? body.costUsd : undefined,
                });
                return jsonResponse(200, {run});
            }
            if (runCancel && request.method === "POST") {
                const runId = decodeURIComponent(runCancel[1]);
                const run = await this.agentRuns.cancelRun(scopedRoomId, runId, actor ?? "admin");
                return jsonResponse(200, {run});
            }

            // Versions: GET/POST /v1/rooms/:id/versions & POST .../versions/:vid/restore
            const versionsList = /^\/v1\/rooms\/[^/]+\/versions$/.exec(url.pathname);
            const versionRestore = /^\/v1\/rooms\/[^/]+\/versions\/([^/]+)\/restore$/.exec(url.pathname);
            if (versionsList && request.method === "GET") {
                return jsonResponse(200, {versions: await this.versions.listVersions(scopedRoomId)});
            }
            if (versionsList && request.method === "POST") {
                const body = (await request.json()) as Record<string, unknown>;
                const version = await this.versions.createVersion({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    label: typeof body.label === "string" ? body.label : undefined,
                    text: typeof body.text === "string" ? body.text : "",
                    author: actor ?? (typeof body.author === "string" ? body.author : "anonymous"),
                });
                return jsonResponse(201, {version});
            }
            if (versionRestore && request.method === "POST") {
                const versionId = decodeURIComponent(versionRestore[1]);
                const version = await this.versions.getVersion(scopedRoomId, versionId);
                if (!version) return jsonResponse(404, {error: "version_not_found"});
                return jsonResponse(200, {version, restoredText: version.text});
            }

            return jsonResponse(405, {error: "method_not_allowed"});
        } catch (error) {
            if (error instanceof LeaseConflictError) {
                return jsonResponse(409, {error: error.code, message: error.message, existingLease: error.existingLease});
            }
            if (error instanceof GuardError) {
                return jsonResponse(error.status, {error: error.code, message: error.message});
            }
            return jsonResponse(400, {error: "bad_request", message: error instanceof Error ? error.message : String(error)});
        }
    }
}

/** Extract room ID from `/ws?room=<id>`, `/rooms/<id>/ws`, `/rooms/<id>/healthz`, or `/v1/rooms/<id>/(threads|proposals|leases|agent-runs|versions)*`. */
export function resolveRoomIdFromUrl(url: URL): string | null {
    const queryRoom = url.searchParams.get("room")?.trim();
    if (queryRoom) return queryRoom;
    const roomMatch = /^\/rooms\/([^/]+)\/(?:ws|healthz)$/.exec(url.pathname);
    if (roomMatch) return decodeURIComponent(roomMatch[1]);
    const apiMatch = /^\/v1\/rooms\/([^/]+)\/(?:threads|proposals|leases|agent-runs|versions)(?:\/.*)?$/.exec(url.pathname);
    return apiMatch ? decodeURIComponent(apiMatch[1]) : null;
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

            const agentPolicy = body.agentPolicy && typeof body.agentPolicy === "object" && !Array.isArray(body.agentPolicy)
                ? (body.agentPolicy as AgentPolicy)
                : undefined;
            const signed = await signRoomJwt({
                secret: env.DOC_SYNC_JWT_SECRET,
                issuer: env.DOC_SYNC_JWT_ISSUER ?? "doc-sync-cloud",
                actor: body.actor.trim(),
                tenantId: apiKey.tenantId,
                projectId: apiKey.projectId,
                roomId,
                roles: rawRoles as DocumentRole[],
                ttlSec,
                agentPolicy,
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
