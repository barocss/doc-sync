import type {NodeJSON} from "../../../packages/doc-sync/src/crdt/model.ts";
import type {Schema} from "../../../packages/doc-sync/src/crdt/schema.ts";
import {BUILTIN_GRAPHIC_SCHEMA} from "../../../packages/doc-sync/src/graphic/schema.ts";
import {
    DurableHubStore,
    GuardError,
    TokenBucketRateLimiter,
    WsRoomHandler,
    assertRole,
    createStaticTokenAuthenticator,
    extractBearerToken,
} from "../../../packages/doc-sync/src/server/index.ts";
import type {
    AgentPolicy,
    Authenticator,
    DocumentRole,
    StaticTokenGrant,
} from "../../../packages/doc-sync/src/server/index.ts";
import {
    LeaseConflictError,
    LeaseManager,
    MemoryAgentRunStore,
    MemoryProposalStore,
    MemoryThreadStore,
    MemoryVersionStore,
    QuotaEnforcer,
    RoomEventBus,
    UsageMeter,
    createJwtAuthenticator,
    createLlmProviderFromEnv,
    signRoomJwt,
    summarizeAgentRuns,
} from "../../../packages/doc-sync-cloud/src/index.ts";
import type {
    AgentRunStatus,
    AgentRunStore,
    AnchorRange,
    LlmProvider,
    PlanQuota,
    PlanTier,
    ProposalOperation,
    ProposalStatus,
    ProposalStore,
    ThreadStatus,
    ThreadStore,
    VersionStore,
} from "../../../packages/doc-sync-cloud/src/index.ts";
import {CfWebSocketAdapter} from "./cf-socket.ts";
import {DurableObjectStorageAdapter} from "./do-storage.ts";
import type {CfDurableObjectState, CfWebSocket, CfWorkerEnv} from "./cf-types.ts";
import {renderEdgeSandboxHtml} from "./sandbox.ts";

export const DEFAULT_WORKER_SCHEMA: Schema = {
    root: "document",
    marks: ["bold", "italic"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

export const DEFAULT_SHEET_SCHEMA: Schema = {
    root: "sheet",
    marks: [],
    nodes: {
        sheet: {shape: "flow", children: ["note", "cell"], default: "note"},
        note: {shape: "text"},
        cell: {
            shape: "atom",
            attrs: {
                row: {default: 0, min: 0, max: 1000},
                col: {default: 0, min: 0, max: 100},
                value: {default: ""},
                formula: {default: ""},
                fill: {default: ""},
                bold: {default: false, values: [true, false]},
            },
        },
    },
};

/** Resolve multi-modal CRDT schema per room prefix (`canvas-*`/`board-*` -> Graphic, `sheet-*`/`grid-*` -> Sheet). */
export function resolveWorkerRoomSchema(docId: string, fallback: Schema = DEFAULT_WORKER_SCHEMA): Schema {
    const logical = docId.includes(":") ? docId.slice(docId.lastIndexOf(":") + 1) : docId;
    if (logical.startsWith("canvas-") || logical.startsWith("board-")) return BUILTIN_GRAPHIC_SCHEMA;
    if (logical.startsWith("sheet-") || logical.startsWith("grid-")) return DEFAULT_SHEET_SCHEMA;
    return fallback;
}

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

function isSandboxCorsEnabled(env: Partial<CfWorkerEnv>): boolean {
    return env.DOC_SYNC_SANDBOX_MODE !== "false";
}

function withCorsHeaders(response: Response, env: Partial<CfWorkerEnv>): Response {
    if (!isSandboxCorsEnabled(env) || response.status === 101) return response;
    const headers = new Headers(response.headers);
    headers.set("access-control-allow-origin", "*");
    headers.set("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
    headers.set("access-control-allow-headers", "content-type, authorization");
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

function extractLlmEnv(env: Partial<CfWorkerEnv>): Record<string, string | undefined> {
    return {
        DOC_SYNC_LLM_MODEL: env.DOC_SYNC_LLM_MODEL,
        GEMINI_API_KEY: env.GEMINI_API_KEY,
        OPENAI_API_KEY: env.OPENAI_API_KEY,
        OPENAI_BASE_URL: env.OPENAI_BASE_URL,
        ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    };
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
    readonly roomEvents: RoomEventBus;
    readonly llmProvider: LlmProvider;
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
        this.roomEvents = new RoomEventBus();
        this.llmProvider = createLlmProviderFromEnv(extractLlmEnv(env));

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
            hubOptions: docId => ({schema: resolveWorkerRoomSchema(docId, schema)}),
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

        if (/^\/v1\/rooms\/([^/]+)\/events$/.test(url.pathname) && request.method === "GET") {
            return this.handleRoomEventsSse(request, url);
        }

        if (url.pathname === "/v1/mcp" && request.method === "POST") {
            return this.handleEdgeMcpCall(request);
        }

        if (/^\/v1\/rooms\/([^/]+)\/(?:proposals|leases|agent-runs|versions|ask-ai)(?:\/.*)?$/.test(url.pathname)) {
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
                this.roomEvents.publish(scopedRoomId, "proposal.created", {proposal});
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
                this.roomEvents.publish(scopedRoomId, "lease.acquired", {lease});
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
                const liveHub = this.store.peek(scopedRoomId);
                const providedModel = body.model && typeof body.model === "object" && !Array.isArray(body.model)
                    ? (body.model as NodeJSON)
                    : null;
                const version = await this.versions.createVersion({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    label: typeof body.label === "string" ? body.label : undefined,
                    text: typeof body.text === "string" ? body.text : undefined,
                    model: providedModel ?? (liveHub && liveHub.getSchema() ? liveHub.doc.toJSON() : null),
                    checkpoint: liveHub ? liveHub.checkpoint() : null,
                    schemaVersion: liveHub?.schemaVersion ?? null,
                    author: actor ?? (typeof body.author === "string" ? body.author : "anonymous"),
                });
                return jsonResponse(201, {version});
            }
            if (versionRestore && request.method === "POST") {
                const versionId = decodeURIComponent(versionRestore[1]);
                const version = await this.versions.getVersion(scopedRoomId, versionId);
                if (!version) return jsonResponse(404, {error: "version_not_found"});
                let appliedOnServer = false;
                let opCount = 0;
                if (version.model) {
                    const restored = await this.store.restoreModel(scopedRoomId, version.model, {
                        actor: "~version-restore",
                    });
                    appliedOnServer = true;
                    opCount = restored.opCount;
                }
                return jsonResponse(200, {
                    version,
                    restoredText: version.text,
                    restoredModel: version.model,
                    appliedOnServer,
                    opCount,
                });
            }

            // Ask AI: POST /v1/rooms/:id/ask-ai (acquires lease -> calls edge LLM/fallback -> creates Track-Changes proposal -> publishes SSE)
            const askAiMatch = /^\/v1\/rooms\/[^/]+\/ask-ai$/.exec(url.pathname);
            if (askAiMatch && request.method === "POST") {
                if (this.quota) {
                    const prior = await this.agentRuns.listRuns({tenantId});
                    this.quota.assertAiBudgetAllowed(tenantId, summarizeAgentRuns(prior).totalCostUsd);
                }
                const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
                const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
                if (!prompt) {
                    return jsonResponse(400, {error: "invalid_prompt", message: "prompt must be a non-empty string"});
                }
                const originalText = typeof body?.originalText === "string" ? body.originalText : "";
                const documentText = typeof body?.documentText === "string" ? body.documentText : "";
                const agentId = actor ?? (typeof body?.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : "agent-copilot");
                const sectionId = typeof body?.sectionId === "string" && body.sectionId.trim() ? body.sectionId.trim() : "ask-ai-selection";
                if (agentPolicy?.allowedSections && !agentPolicy.allowedSections.includes(sectionId)) {
                    return jsonResponse(403, {error: "section_not_allowed", message: `Section "${sectionId}" is not allowed by agentPolicy`});
                }

                const run = await this.agentRuns.startRun({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    agentId,
                    model: this.llmProvider.model,
                    task: prompt.slice(0, 160),
                    status: "thinking",
                });
                this.roomEvents.publish(scopedRoomId, "agent.run.started", {run});

                const lease = this.leases.acquire({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    sectionId,
                    holder: agentId,
                    intent: `ask-ai: ${prompt.slice(0, 60)}`,
                    ttlSec: 30,
                });
                this.roomEvents.publish(scopedRoomId, "lease.acquired", {lease});

                try {
                    const openThreads = await this.threads.listThreads(scopedRoomId, {status: "open"});
                    const systemPrompt =
                        "You are DocSync AI Copilot running on Cloudflare Durable Objects. " +
                        "Return ONLY the concise replacement or inserted text without markdown fences or preamble.";
                    const userPrompt = [
                        `Instruction: ${prompt}`,
                        originalText ? `Selected text to replace:\n${originalText}` : "",
                        documentText ? `Document context:\n${documentText.slice(0, 2000)}` : "",
                        openThreads.length ? `Open review threads: ${openThreads.length}` : "",
                    ].filter(Boolean).join("\n\n");

                    const generated = await this.llmProvider.generate({systemPrompt, userPrompt});
                    const proposal = await this.proposals.createProposal({
                        roomId: scopedRoomId,
                        tenantId,
                        projectId,
                        agentId,
                        model: generated.model,
                        runId: run.id,
                        operation: originalText ? "replace" : "insert",
                        anchor: (body?.anchor as AnchorRange | null | undefined) ?? null,
                        originalText,
                        proposedText: generated.text,
                        rationale: `Ask AI (${generated.provider}/${generated.model}): ${prompt.slice(0, 120)}`,
                        confidence: 0.92,
                    });
                    this.roomEvents.publish(scopedRoomId, "proposal.created", {proposal});

                    const finishedRun = await this.agentRuns.updateRun(scopedRoomId, run.id, {
                        status: "awaiting_review",
                        promptTokens: generated.promptTokens,
                        completionTokens: generated.completionTokens,
                        costUsd: generated.costUsd,
                    });
                    this.roomEvents.publish(scopedRoomId, "agent.run.updated", {run: finishedRun});
                    return jsonResponse(201, {proposal, run: finishedRun, provider: generated.provider});
                } finally {
                    if (this.leases.release(scopedRoomId, lease.id, agentId)) {
                        this.roomEvents.publish(scopedRoomId, "lease.released", {leaseId: lease.id, sectionId});
                    }
                }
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

    private async handleRoomEventsSse(request: Request, url: URL): Promise<Response> {
        const match = /^\/v1\/rooms\/([^/]+)\/events$/.exec(url.pathname);
        if (!match) return jsonResponse(404, {error: "not_found"});
        const roomId = decodeURIComponent(match[1]);
        let scopedRoomId = roomId;
        if (this.authenticator) {
            const queryToken = url.searchParams.get("token")?.trim();
            const authHeader = request.headers.get("authorization") ?? (queryToken ? `Bearer ${queryToken}` : undefined);
            const auth = await this.authenticator.authenticate({authorization: authHeader, docId: roomId});
            if (!auth) return jsonResponse(401, {error: "unauthorized", message: "Valid room token required"});
            assertRole(auth, "read");
            scopedRoomId = auth.scopedDocId ?? roomId;
        }

        const encoder = new TextEncoder();
        let unsubscribe: (() => void) | null = null;
        const stream = new ReadableStream<Uint8Array>({
            start: controller => {
                controller.enqueue(encoder.encode(`event: connected\ndata: ${JSON.stringify({roomId, scopedRoomId})}\n\n`));
                unsubscribe = this.roomEvents.subscribe(scopedRoomId, event => {
                    try {
                        controller.enqueue(encoder.encode(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
                    } catch {
                        unsubscribe?.();
                    }
                });
                request.signal?.addEventListener("abort", () => {
                    unsubscribe?.();
                    try { controller.close(); } catch { /* ignore */ }
                });
            },
            cancel: () => {
                unsubscribe?.();
            },
        });
        return new Response(stream, {
            status: 200,
            headers: {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-cache, no-transform",
            },
        });
    }

    private async handleEdgeMcpCall(request: Request): Promise<Response> {
        const rpc = (await request.json().catch(() => null)) as {
            id?: string | number | null;
            params?: {name?: string; arguments?: Record<string, unknown>};
        } | null;
        const id = rpc?.id ?? null;
        const toolName = rpc?.params?.name ?? "";
        const args = rpc?.params?.arguments ?? {};
        const roomId = typeof args.roomId === "string" ? args.roomId.trim() : "";
        const tenantId = request.headers.get("x-docsync-tenant-id") ?? "default";
        const projectId = request.headers.get("x-docsync-project-id") ?? "default";
        const scopedRoomId = this.authenticator ? `${tenantId}:${projectId}:${roomId}` : roomId;

        const wrap = (payload: unknown, isError = false) =>
            jsonResponse(200, {
                jsonrpc: "2.0",
                id,
                result: {content: [{type: "text", text: JSON.stringify(payload)}], ...(isError ? {isError: true} : {})},
            });

        if (toolName === "docsync_read_context") {
            const [openThreads, pendingProposals, runs] = await Promise.all([
                this.threads.listThreads(scopedRoomId, {status: "open"}),
                this.proposals.listProposals(scopedRoomId, {status: "pending"}),
                this.agentRuns.listRuns({roomId: scopedRoomId, limit: 10}),
            ]);
            return wrap({roomId, openThreads, pendingProposals, activeLeases: this.leases.list({roomId: scopedRoomId}), recentRuns: runs});
        }
        if (toolName === "docsync_propose_edit") {
            const proposal = await this.proposals.createProposal({
                roomId: scopedRoomId,
                tenantId,
                projectId,
                agentId: typeof args.agentId === "string" ? args.agentId : "mcp-edge-agent",
                model: typeof args.model === "string" ? args.model : "mcp-client",
                originalText: typeof args.originalText === "string" ? args.originalText : "",
                proposedText: typeof args.proposedText === "string" ? args.proposedText : "",
                rationale: typeof args.rationale === "string" ? args.rationale : "",
            });
            this.roomEvents.publish(scopedRoomId, "proposal.created", {proposal});
            return wrap({proposal});
        }
        if (toolName === "docsync_acquire_lease") {
            try {
                const lease = this.leases.acquire({
                    roomId: scopedRoomId,
                    tenantId,
                    projectId,
                    sectionId: String(args.sectionId ?? ""),
                    holder: typeof args.holder === "string" ? args.holder : "mcp-edge-agent",
                    intent: typeof args.intent === "string" ? args.intent : "mcp-editing",
                    ttlSec: args.ttlSec === undefined ? 30 : Number(args.ttlSec),
                });
                this.roomEvents.publish(scopedRoomId, "lease.acquired", {lease});
                return wrap({lease});
            } catch (err) {
                if (err instanceof LeaseConflictError) {
                    return wrap({error: err.code, message: err.message, existingLease: err.existingLease}, true);
                }
                throw err;
            }
        }
        if (toolName === "docsync_release_lease") {
            const leaseId = String(args.leaseId ?? "");
            const released = this.leases.release(scopedRoomId, leaseId, typeof args.holder === "string" ? args.holder : undefined);
            if (released) this.roomEvents.publish(scopedRoomId, "lease.released", {leaseId});
            return wrap({released, leaseId});
        }
        if (toolName === "docsync_create_thread") {
            const thread = await this.threads.createThread({
                roomId: scopedRoomId,
                actor: typeof args.actor === "string" ? args.actor : "mcp-edge-agent",
                body: typeof args.body === "string" ? args.body : "",
                anchor: null,
            });
            this.roomEvents.publish(scopedRoomId, "thread.created", {thread});
            return wrap({thread});
        }
        if (toolName === "docsync_list_runs") {
            const runs = await this.agentRuns.listRuns({roomId: scopedRoomId, limit: 20});
            return wrap({runs, summary: summarizeAgentRuns(runs)});
        }
        return jsonResponse(200, {jsonrpc: "2.0", id, error: {code: -32601, message: `Unknown MCP tool "${toolName}"`}});
    }
}

/** Extract room ID from `/ws?room=<id>`, `/rooms/<id>/ws`, `/rooms/<id>/healthz`, or `/v1/rooms/<id>/(threads|proposals|leases|agent-runs|versions|events|ask-ai)*`. */
export function resolveRoomIdFromUrl(url: URL): string | null {
    const queryRoom = url.searchParams.get("room")?.trim();
    if (queryRoom) return queryRoom;
    const roomMatch = /^\/rooms\/([^/]+)\/(?:ws|healthz)$/.exec(url.pathname);
    if (roomMatch) return decodeURIComponent(roomMatch[1]);
    const apiMatch = /^\/v1\/rooms\/([^/]+)\/(?:threads|proposals|leases|agent-runs|versions|events|ask-ai)(?:\/.*)?$/.exec(url.pathname);
    return apiMatch ? decodeURIComponent(apiMatch[1]) : null;
}

async function handleWorkerFetch(request: Request, env: CfWorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS" && isSandboxCorsEnabled(env)) {
        return new Response(null, {status: 204});
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/demo")) {
        const authMode = env.DOC_SYNC_JWT_SECRET
            ? "jwt"
            : env.DOC_SYNC_TOKENS
                ? "static-tokens"
                : "open-sandbox";
        const provider = createLlmProviderFromEnv(extractLlmEnv(env));
        return new Response(
            renderEdgeSandboxHtml({
                authMode,
                llmProvider: `${provider.provider}/${provider.model}`,
                assetsBound: Boolean(env.ASSETS),
            }),
            {
                status: 200,
                headers: {
                    "content-type": "text/html; charset=utf-8",
                    "cache-control": "no-store",
                },
            },
        );
    }

    if (request.method === "GET" && url.pathname.startsWith("/cdn/")) {
        if (!env.ASSETS) {
            return jsonResponse(503, {
                error: "assets_not_configured",
                message: "Static ASSETS binding is not configured. Run `node scripts/prepare-edge-sandbox.mjs` and deploy with `[assets]` in wrangler.toml.",
            });
        }
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status === 200) {
            const headers = new Headers(assetRes.headers);
            if (!headers.has("cache-control")) {
                headers.set("cache-control", "public, max-age=300");
            }
            return new Response(assetRes.body, {status: assetRes.status, statusText: assetRes.statusText, headers});
        }
        return assetRes;
    }

    if (request.method === "GET" && url.pathname === "/healthz") {
        return jsonResponse(200, {
            status: "ok",
            runtime: "cloudflare-workers",
            sandbox: isSandboxCorsEnabled(env),
            assets: Boolean(env.ASSETS),
        });
    }

    if (request.method === "POST" && url.pathname === "/v1/mcp") {
        const apiKeys = parseJson<EdgeTenantApiKey[]>(env.DOC_SYNC_API_KEYS, "DOC_SYNC_API_KEYS") ?? [];
        const apiKey = apiKeys.length > 0 ? matchApiKey(request.headers.get("authorization"), apiKeys) : null;
        if (apiKeys.length > 0 && !apiKey) {
            return jsonResponse(401, {error: "unauthorized", message: "Valid tenant API key required for /v1/mcp"});
        }
        const rawBody = await request.text();
        const rpc = parseJson<{id?: string | number | null; method?: string; params?: {name?: string; arguments?: Record<string, unknown>}}>(rawBody, "MCP body");
        const id = rpc?.id ?? null;
        if (rpc?.method === "initialize") {
            return jsonResponse(200, {
                jsonrpc: "2.0",
                id,
                result: {protocolVersion: "2024-11-05", serverInfo: {name: "doc-sync-edge-mcp", version: "0.1.0"}, capabilities: {tools: {}}},
            });
        }
        if (rpc?.method === "tools/list") {
            return jsonResponse(200, {
                jsonrpc: "2.0",
                id,
                result: {
                    tools: [
                        {name: "docsync_read_context", description: "Read room threads, proposals, leases, and runs."},
                        {name: "docsync_propose_edit", description: "Submit an AI Track-Changes proposal."},
                        {name: "docsync_acquire_lease", description: "Acquire a cooperative section lease."},
                        {name: "docsync_release_lease", description: "Release a cooperative section lease."},
                        {name: "docsync_create_thread", description: "Create an anchor-bound review thread."},
                        {name: "docsync_list_runs", description: "List AI agent runs and cost summary."},
                    ],
                },
            });
        }
        if (rpc?.method === "tools/call") {
            const roomId = typeof rpc.params?.arguments?.roomId === "string" ? rpc.params.arguments.roomId.trim() : "";
            if (!roomId) {
                return jsonResponse(200, {jsonrpc: "2.0", id, error: {code: -32602, message: "roomId is required"}});
            }
            const doId = env.DOC_SYNC_ROOMS.idFromName(roomId);
            const stub = env.DOC_SYNC_ROOMS.get(doId);
            return stub.fetch(new Request(request.url, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-docsync-tenant-id": apiKey?.tenantId ?? "default",
                    "x-docsync-project-id": apiKey?.projectId ?? "default",
                },
                body: rawBody,
            }));
        }
        return jsonResponse(200, {jsonrpc: "2.0", id, error: {code: -32601, message: `Unsupported MCP method "${String(rpc?.method)}"`}});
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
        return jsonResponse(400, {error: "missing_room", hint: "Connect to /ws?room=<roomId>, /rooms/<roomId>/ws, or open /demo"});
    }

    const id = env.DOC_SYNC_ROOMS.idFromName(roomId);
    const stub = env.DOC_SYNC_ROOMS.get(id);
    return stub.fetch(request);
}

export default {
    async fetch(request: Request, env: CfWorkerEnv): Promise<Response> {
        const response = await handleWorkerFetch(request, env);
        return withCorsHeaders(response, env);
    },
};
