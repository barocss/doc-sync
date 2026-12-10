import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../../../packages/doc-sync/src/client/index.ts";
import {SOCKET_READY_STATE, WebSocketTransport} from "../../../packages/doc-sync/src/sync/index.ts";
import type {MessageSocket} from "../../../packages/doc-sync/src/sync/index.ts";
import {DurableHubStore} from "../../../packages/doc-sync/src/server/index.ts";
import {Doc} from "../../../packages/doc-sync/src/crdt/doc.ts";
import type {
    CfDurableObjectState,
    CfDurableObjectStorage,
    CfDurableObjectStorageListOptions,
    CfDurableObjectTransaction,
    CfWebSocket,
    CfWorkerEnv,
} from "../src/cf-types.ts";
import {DurableObjectStorageAdapter} from "../src/do-storage.ts";
import worker, {
    DEFAULT_SHEET_SCHEMA,
    DEFAULT_WORKER_SCHEMA,
    DocSyncRoomDurableObject,
    resolveRoomIdFromUrl,
    resolveWorkerRoomSchema,
} from "../src/index.ts";
import {BUILTIN_GRAPHIC_SCHEMA} from "../../../packages/doc-sync/src/graphic/schema.ts";

class InMemoryCfStorage implements CfDurableObjectStorage {
    private readonly kv = new Map<string, unknown>();

    async get<T = unknown>(key: string): Promise<T | undefined> {
        const val = this.kv.get(key);
        return val === undefined ? undefined : (structuredClone(val) as T);
    }

    async put<T = unknown>(key: string, value: T): Promise<void> {
        this.kv.set(key, structuredClone(value));
    }

    async delete(keys: string | string[]): Promise<boolean | number> {
        if (Array.isArray(keys)) {
            let count = 0;
            for (const key of keys) {
                if (this.kv.delete(key)) count += 1;
            }
            return count;
        }
        return this.kv.delete(keys);
    }

    async list<T = unknown>(options: CfDurableObjectStorageListOptions = {}): Promise<Map<string, T>> {
        const keys = [...this.kv.keys()]
            .filter(key => (!options.prefix || key.startsWith(options.prefix)))
            .sort();
        const result = new Map<string, T>();
        for (const key of keys) {
            result.set(key, structuredClone(this.kv.get(key)) as T);
        }
        return result;
    }

    async transaction<T>(closure: (txn: CfDurableObjectTransaction) => Promise<T>): Promise<T> {
        return closure(this);
    }

    keyCount(prefix: string): number {
        let count = 0;
        for (const key of this.kv.keys()) {
            if (key.startsWith(prefix)) count += 1;
        }
        return count;
    }
}

function createMockCfSocketPair(): {client: MessageSocket; server: CfWebSocket} {
    let state: number = SOCKET_READY_STATE.OPEN;
    const messageListeners: Array<(event: {data: unknown}) => void> = [];
    const closeListeners: Array<(event: {code?: number; reason?: string}) => void> = [];
    const errorListeners: Array<(event: unknown) => void> = [];

    const client: MessageSocket = {
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("Client closed");
            queueMicrotask(() => {
                if (state === SOCKET_READY_STATE.OPEN) {
                    for (const fn of messageListeners) fn({data});
                }
            });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => {
                client.onclose?.({code, reason});
                for (const fn of closeListeners) fn({code, reason});
            });
        },
    };

    const server: CfWebSocket = {
        get readyState() { return state; },
        accept() {
            // Ready in mock.
        },
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) return;
            queueMicrotask(() => {
                if (state === SOCKET_READY_STATE.OPEN) {
                    client.onmessage?.({data});
                }
            });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => {
                for (const fn of closeListeners) fn({code, reason});
                client.onclose?.({code, reason});
            });
        },
        addEventListener(type: string, listener: (event: never) => void) {
            if (type === "message") messageListeners.push(listener as (event: {data: unknown}) => void);
            if (type === "close") closeListeners.push(listener as (event: {code?: number; reason?: string}) => void);
            if (type === "error") errorListeners.push(listener as (event: unknown) => void);
        },
    };

    return {client, server};
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function readFirstText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("DurableObjectStorageAdapter persists WAL, compacts checkpoints, and recovers across DO restarts", async () => {
    const cfStorage = new InMemoryCfStorage();
    const adapter = new DurableObjectStorageAdapter(cfStorage);

    const store1 = new DurableHubStore(adapter, {compactEvery: 2});
    await store1.open("edge-room", {schema: DEFAULT_WORKER_SCHEMA});

    const doc = new Doc("alice", DEFAULT_WORKER_SCHEMA);
    const op1 = doc.edit([{op: "insert", at: [0, 0], content: "Edge"}]).ops;
    const op2 = doc.edit([{op: "insert", at: [0, 4], content: " DO"}]).ops;
    const op3 = doc.edit([{op: "insert", at: [0, 7], content: "!"}]).ops;

    await store1.mutate("edge-room", hub => { hub.submit({actor: "alice", seq: 1, ops: op1}); });
    assert.equal(cfStorage.keyCount("rec:edge-room:"), 1);

    await store1.mutate("edge-room", hub => { hub.submit({actor: "alice", seq: 2, ops: op2}); });
    assert.equal(cfStorage.keyCount("rec:edge-room:"), 0);

    await store1.mutate("edge-room", hub => { hub.submit({actor: "alice", seq: 3, ops: op3}); });
    assert.equal(cfStorage.keyCount("rec:edge-room:"), 1);

    const originalEpoch = (await store1.open("edge-room", {schema: DEFAULT_WORKER_SCHEMA})).epoch;

    // Simulate Durable Object eviction & cold restart.
    const store2 = new DurableHubStore(adapter, {compactEvery: 2});
    const recovered = await store2.open("edge-room", {schema: DEFAULT_WORKER_SCHEMA});
    assert.equal(recovered.epoch, originalEpoch);
    assert.equal(recovered.serverSeq, 3);
    const run = recovered.doc.toJSON().children?.[0]?.runs?.[0];
    assert.ok(run && "text" in run);
    assert.equal(run.text, "Edge DO!");
});

test("DocSyncRoomDurableObject routes rooms and synchronizes two clients via CfWebSocketAdapter", async () => {
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/ws?room=room-a")), "room-a");
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/rooms/team%201/ws")), "team 1");

    const state: CfDurableObjectState = {
        id: {toString: () => "do-id-room-a", name: "room-a"},
        storage: new InMemoryCfStorage(),
    };
    const room = new DocSyncRoomDurableObject(state, {
        COMPACT_EVERY: "2",
        DOC_SYNC_TOKENS: JSON.stringify([
            {token: "t-alice", actor: "alice", docId: "room-a", roles: ["read", "write"]},
            {token: "t-bob", actor: "bob", docId: "room-a", roles: ["read", "write"]},
        ]),
    });

    const alicePair = createMockCfSocketPair();
    const bobPair = createMockCfSocketPair();
    room.acceptWebSocket(alicePair.server);
    room.acceptWebSocket(bobPair.server);

    const alice = new Client({
        schema: DEFAULT_WORKER_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            docId: "room-a",
            actor: "alice",
            token: "t-alice",
            reconnect: false,
            createSocket: () => alicePair.client,
        }),
    });
    const bob = new Client({
        schema: DEFAULT_WORKER_SCHEMA,
        actor: "bob",
        transport: new WebSocketTransport({
            docId: "room-a",
            actor: "bob",
            token: "t-bob",
            reconnect: false,
            createSocket: () => bobPair.client,
        }),
    });

    try {
        alice.connect();
        bob.connect();
        await waitFor(() => room.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 25));

        alice.edit([{op: "insert", at: [0, 0], content: "Hello Cloudflare"}]);
        await waitFor(() => readFirstText(bob) === "Hello Cloudflare");

        const healthRes = await room.fetch(new Request("https://edge.example/rooms/room-a/healthz"));
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as {runtime: string; connections: number};
        assert.equal(health.runtime, "cloudflare-durable-object");
        assert.equal(health.connections, 2);
    } finally {
        alice.disconnect();
        bob.disconnect();
    }
});

test("Cloudflare Worker edge parity mints Room JWTs and enforces thread quotas inside Durable Objects", async () => {
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/spec-9/threads")), "spec-9");

    const roomMap = new Map<string, DocSyncRoomDurableObject>();
    const env = {
        DOC_SYNC_JWT_SECRET: "edge-hs256-test-secret",
        DOC_SYNC_API_KEYS: JSON.stringify([{key: "sk_edge_acme", tenantId: "acme", projectId: "docs"}]),
        DOC_SYNC_PLANS: JSON.stringify({acme: {plan: "free", maxThreadsPerRoom: 1}}),
        DOC_SYNC_ROOMS: {
            idFromName: (name: string) => ({toString: () => `do-${name}`, name}),
            get: (id: {toString: () => string; name?: string}) => {
                let instance = roomMap.get(id.toString());
                if (!instance) {
                    instance = new DocSyncRoomDurableObject(
                        {id, storage: new InMemoryCfStorage()},
                        env,
                    );
                    roomMap.set(id.toString(), instance);
                }
                return instance;
            },
        },
    };

    // Mint a Room JWT at the edge Worker.
    const authRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/spec-9/authorize", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_edge_acme"},
            body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
        }),
        env,
    );
    assert.equal(authRes.status, 200);
    const auth = (await authRes.json()) as {token: string; scopedRoomId: string};
    assert.equal(auth.scopedRoomId, "acme:docs:spec-9");

    // Create 1st thread routed through edge Worker -> Durable Object.
    const createRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/spec-9/threads", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${auth.token}`},
            body: JSON.stringify({body: "Edge thread @bob", anchor: {anchor: "A@1", focus: "A@4"}}),
        }),
        env,
    );
    assert.equal(createRes.status, 201);
    const {thread} = (await createRes.json()) as {thread: {id: string}};

    // 2nd thread hits QuotaEnforcer (429 quota_threads_exceeded).
    const quotaRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/spec-9/threads", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${auth.token}`},
            body: JSON.stringify({body: "Blocked thread"}),
        }),
        env,
    );
    assert.equal(quotaRes.status, 429);
    const quotaErr = (await quotaRes.json()) as {error: string};
    assert.equal(quotaErr.error, "quota_threads_exceeded");

    // Reply and resolve thread via edge Worker.
    const replyRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/spec-9/threads/${thread.id}/comments`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${auth.token}`},
            body: JSON.stringify({body: "Handled on edge"}),
        }),
        env,
    );
    assert.equal(replyRes.status, 201);

    const resolveRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/spec-9/threads/${thread.id}`, {
            method: "PATCH",
            headers: {"content-type": "application/json", authorization: `Bearer ${auth.token}`},
            body: JSON.stringify({status: "resolved"}),
        }),
        env,
    );
    assert.equal(resolveRes.status, 200);
});

test("Cloudflare Durable Objects provide full AI parity: proposals, leases, agentPolicy, runs Kill-Switch, and versions", async () => {
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/ai-edge/proposals")), "ai-edge");
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/ai-edge/leases")), "ai-edge");
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/ai-edge/agent-runs")), "ai-edge");
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/ai-edge/versions")), "ai-edge");

    const rooms = new Map<string, DocSyncRoomDurableObject>();
    const env: CfWorkerEnv = {
        DOC_SYNC_JWT_SECRET: "edge-ai-parity-secret",
        DOC_SYNC_API_KEYS: JSON.stringify([{key: "sk_edge_ai", tenantId: "acme", projectId: "edge"}]),
        DOC_SYNC_ROOMS: {
            idFromName(name: string) {
                return {toString: () => `do:${name}`, name};
            },
            get(id) {
                let room = rooms.get(id.toString());
                if (!room) {
                    room = new DocSyncRoomDurableObject({id, storage: new InMemoryCfStorage()}, env);
                    rooms.set(id.toString(), room);
                }
                return {fetch: (req: Request) => room!.fetch(req)};
            },
        },
    };

    const mint = async (actor: string, agentPolicy?: {mode?: "propose_only" | "direct_edit"; allowedSections?: string[]}) => {
        const res = await worker.fetch(
            new Request("https://edge.example/v1/rooms/ai-edge/authorize", {
                method: "POST",
                headers: {"content-type": "application/json", authorization: "Bearer sk_edge_ai"},
                body: JSON.stringify({actor, roles: ["read", "write"], agentPolicy}),
            }),
            env,
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as {token: string}).token;
    };

    const agent1 = await mint("agent-edge-1", {mode: "propose_only", allowedSections: ["intro"]});
    const agent2 = await mint("agent-edge-2");

    // 1. Leases with agentPolicy.allowedSections + 409 conflict
    const okLease = await worker.fetch(
        new Request("https://edge.example/v1/rooms/ai-edge/leases", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent1}`},
            body: JSON.stringify({sectionId: "intro", intent: "edge polish"}),
        }),
        env,
    );
    assert.equal(okLease.status, 201);

    const forbiddenLease = await worker.fetch(
        new Request("https://edge.example/v1/rooms/ai-edge/leases", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent1}`},
            body: JSON.stringify({sectionId: "pricing"}),
        }),
        env,
    );
    assert.equal(forbiddenLease.status, 403);

    const conflictLease = await worker.fetch(
        new Request("https://edge.example/v1/rooms/ai-edge/leases", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent2}`},
            body: JSON.stringify({sectionId: "intro"}),
        }),
        env,
    );
    assert.equal(conflictLease.status, 409);

    // 2. Proposals: create -> accept -> revert
    const propRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/ai-edge/proposals", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent1}`},
            body: JSON.stringify({originalText: "edge v1", proposedText: "edge AI v2", rationale: "Edge clarity"}),
        }),
        env,
    );
    assert.equal(propRes.status, 201);
    const {proposal} = (await propRes.json()) as {proposal: {id: string}};

    const acceptRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/ai-edge/proposals/${proposal.id}/accept`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent2}`},
            body: JSON.stringify({}),
        }),
        env,
    );
    assert.equal(acceptRes.status, 200);

    const revertRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/ai-edge/proposals/${proposal.id}/revert`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent2}`},
            body: JSON.stringify({}),
        }),
        env,
    );
    assert.equal(revertRes.status, 200);
    assert.equal(((await revertRes.json()) as {proposal: {status: string}}).proposal.status, "reverted");

    // 3. Agent Runs & Kill-Switch cancel
    const runRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/ai-edge/agent-runs", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent1}`},
            body: JSON.stringify({model: "gemini-2.5-flash", task: "Edge draft"}),
        }),
        env,
    );
    assert.equal(runRes.status, 201);
    const {run} = (await runRes.json()) as {run: {id: string}};

    const cancelRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/ai-edge/agent-runs/${run.id}/cancel`, {
            method: "POST",
            headers: {authorization: `Bearer ${agent2}`},
        }),
        env,
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(((await cancelRes.json()) as {run: {status: string}}).run.status, "cancelled");

    // 4. Version snapshot & restore
    const verRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/ai-edge/versions", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${agent2}`},
            body: JSON.stringify({label: "Edge v1", text: "Restorable edge text"}),
        }),
        env,
    );
    assert.equal(verRes.status, 201);
    const {version} = (await verRes.json()) as {version: {id: string}};

    const restoreRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/ai-edge/versions/${version.id}/restore`, {
            method: "POST",
            headers: {authorization: `Bearer ${agent2}`},
        }),
        env,
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(((await restoreRes.json()) as {restoredText: string}).restoredText, "Restorable edge text");
});

test("Cloudflare Worker exposes Hosted Edge MCP (/v1/mcp) and live Durable Object SSE (/v1/rooms/:id/events)", async () => {
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/mcp-edge/events")), "mcp-edge");

    const rooms = new Map<string, DocSyncRoomDurableObject>();
    const env: CfWorkerEnv = {
        DOC_SYNC_JWT_SECRET: "edge-mcp-sse-secret",
        DOC_SYNC_API_KEYS: JSON.stringify([{key: "sk_edge_mcp", tenantId: "acme", projectId: "edge"}]),
        DOC_SYNC_ROOMS: {
            idFromName(name: string) {
                return {toString: () => `do:${name}`, name};
            },
            get(id) {
                let room = rooms.get(id.toString());
                if (!room) {
                    room = new DocSyncRoomDurableObject({id, storage: new InMemoryCfStorage()}, env);
                    rooms.set(id.toString(), room);
                }
                return {fetch: (req: Request) => room!.fetch(req)};
            },
        },
    };

    const callMcp = async (method: string, params?: Record<string, unknown>) => {
        const res = await worker.fetch(
            new Request("https://edge.example/v1/mcp", {
                method: "POST",
                headers: {"content-type": "application/json", authorization: "Bearer sk_edge_mcp"},
                body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
            }),
            env,
        );
        assert.equal(res.status, 200);
        return (await res.json()) as {result?: Record<string, unknown>};
    };

    // 1. Initialize & list tools at Worker edge
    const init = await callMcp("initialize");
    assert.equal((init.result?.serverInfo as {name: string}).name, "doc-sync-edge-mcp");
    const tools = (await callMcp("tools/list")).result?.tools as Array<{name: string}>;
    assert.equal(tools.length, 6);

    // 2. Mint Room JWT and open live SSE stream on the room's Durable Object
    const authRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/mcp-edge/authorize", {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_edge_mcp"},
            body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
        }),
        env,
    );
    const {token} = (await authRes.json()) as {token: string};

    const ac = new AbortController();
    const sseRes = await worker.fetch(
        new Request(`https://edge.example/v1/rooms/mcp-edge/events?token=${encodeURIComponent(token)}`, {
            signal: ac.signal,
        }),
        env,
    );
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("content-type")?.includes("text/event-stream"), true);

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const readUntil = async (needle: string): Promise<void> => {
        const deadline = Date.now() + 2000;
        while (!buf.includes(needle)) {
            if (Date.now() > deadline) throw new Error(`Timed out waiting for edge SSE "${needle}"`);
            const {value, done} = await reader.read();
            if (done) break;
            buf += decoder.decode(value, {stream: true});
        }
    };

    await readUntil("event: connected");

    // 3. Call MCP docsync_propose_edit -> Durable Object broadcasts proposal.created over SSE!
    const propCall = await callMcp("tools/call", {
        name: "docsync_propose_edit",
        arguments: {roomId: "mcp-edge", agentId: "claude-edge", proposedText: "Edge MCP live SSE push!"},
    });
    const propPayload = JSON.parse((propCall.result?.content as Array<{text: string}>)[0].text) as {proposal: {id: string}};
    assert.ok(propPayload.proposal.id);

    await readUntil("event: proposal.created");
    assert.equal(buf.includes("Edge MCP live SSE push!"), true);

    const ctxCall = await callMcp("tools/call", {
        name: "docsync_read_context",
        arguments: {roomId: "mcp-edge"},
    });
    const ctxPayload = JSON.parse((ctxCall.result?.content as Array<{text: string}>)[0].text) as {pendingProposals: unknown[]};
    assert.equal(ctxPayload.pendingProposals.length, 1);

    ac.abort();
    await reader.cancel().catch(() => undefined);
});

test("Cloudflare Worker serves Edge Sandbox UI (/ & /demo), /cdn/* ASSETS, CORS, multi-modal schemas, and /ask-ai", async () => {
    // 1. Multi-modal schema routing matches cloud-server
    assert.equal(resolveWorkerRoomSchema("doc-intro"), DEFAULT_WORKER_SCHEMA);
    assert.equal(resolveWorkerRoomSchema("canvas-roadmap"), BUILTIN_GRAPHIC_SCHEMA);
    assert.equal(resolveWorkerRoomSchema("acme:proj:board-arch"), BUILTIN_GRAPHIC_SCHEMA);
    assert.equal(resolveWorkerRoomSchema("sheet-q4"), DEFAULT_SHEET_SCHEMA);
    assert.equal(resolveWorkerRoomSchema("acme:proj:grid-budget"), DEFAULT_SHEET_SCHEMA);
    assert.equal(resolveRoomIdFromUrl(new URL("https://edge.example/v1/rooms/demo-ai/ask-ai")), "demo-ai");

    const rooms = new Map<string, DocSyncRoomDurableObject>();
    const env: CfWorkerEnv = {
        DOC_SYNC_SANDBOX_MODE: "true",
        ASSETS: {
            async fetch(req: Request) {
                const p = new URL(req.url).pathname;
                if (p === "/cdn/v1/doc-sync-widget.js") {
                    return new Response("/* mock-widget-bundle */", {
                        status: 200,
                        headers: {"content-type": "application/javascript; charset=utf-8"},
                    });
                }
                return new Response("Not Found", {status: 404});
            },
        },
        DOC_SYNC_ROOMS: {
            idFromName(name: string) {
                return {toString: () => `do:${name}`, name};
            },
            get(id) {
                let room = rooms.get(id.toString());
                if (!room) {
                    room = new DocSyncRoomDurableObject({id, storage: new InMemoryCfStorage()}, env);
                    rooms.set(id.toString(), room);
                }
                return {fetch: (req: Request) => room!.fetch(req)};
            },
        },
    };

    // 2. CORS preflight + GET / and GET /demo
    const optRes = await worker.fetch(new Request("https://edge.example/v1/rooms/demo-ai/ask-ai", {method: "OPTIONS"}), env);
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

    const rootRes = await worker.fetch(new Request("https://edge.example/"), env);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get("content-type")?.includes("text/html"), true);
    const rootHtml = await rootRes.text();
    assert.equal(rootHtml.includes("/cdn/v1/doc-sync-widget.js"), true);
    assert.equal(rootHtml.includes("doc-sync-editor"), true);
    assert.equal(rootHtml.includes("doc-sync-canvas"), true);
    assert.equal(rootHtml.includes("doc-sync-sheet"), true);

    const demoRes = await worker.fetch(new Request("https://edge.example/demo"), env);
    assert.equal(demoRes.status, 200);

    // 3. Static CDN asset served via ASSETS binding
    const cdnRes = await worker.fetch(new Request("https://edge.example/cdn/v1/doc-sync-widget.js"), env);
    assert.equal(cdnRes.status, 200);
    assert.equal(cdnRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(await cdnRes.text(), "/* mock-widget-bundle */");

    // 4. Missing ASSETS returns clear 503 hint
    const noAssetsRes = await worker.fetch(new Request("https://edge.example/cdn/v1/doc-sync-widget.js"), {
        ...env,
        ASSETS: undefined,
    });
    assert.equal(noAssetsRes.status, 503);

    // 5. Open-sandbox POST /v1/rooms/:id/ask-ai creates Track-Changes proposal, tracks run, and releases lease
    const askRes = await worker.fetch(
        new Request("https://edge.example/v1/rooms/demo-ai/ask-ai", {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({
                prompt: "Summarize this collaborative launch checklist.",
                originalText: "Draft launch notes",
                sectionId: "intro",
            }),
        }),
        env,
    );
    assert.equal(askRes.status, 201);
    assert.equal(askRes.headers.get("access-control-allow-origin"), "*");
    const askBody = (await askRes.json()) as {
        proposal: {id: string; status: string; proposedText: string};
        run: {id: string; status: string};
        provider: string;
    };
    assert.equal(askBody.proposal.status, "pending");
    assert.ok(askBody.proposal.proposedText.length > 0);
    assert.equal(askBody.run.status, "awaiting_review");
    assert.equal(askBody.provider, "local");

    // Lease was cleanly released after generation finished
    const leasesRes = await worker.fetch(new Request("https://edge.example/v1/rooms/demo-ai/leases"), env);
    assert.equal(leasesRes.status, 200);
    const {leases} = (await leasesRes.json()) as {leases: unknown[]};
    assert.equal(leases.length, 0);
});
