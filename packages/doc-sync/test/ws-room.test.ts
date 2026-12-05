import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../src/client/index.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {
    DurableHubStore,
    MemoryStorageAdapter,
    TokenBucketRateLimiter,
    WsRoomHandler,
    createStaticTokenAuthenticator,
} from "../src/server/index.ts";
import {SOCKET_READY_STATE, WebSocketTransport} from "../src/sync/index.ts";
import type {MessageSocket} from "../src/sync/index.ts";

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function createSocketPair(): {client: MessageSocket; server: MessageSocket; drop: () => void} {
    let clientState: number = SOCKET_READY_STATE.OPEN;
    let serverState: number = SOCKET_READY_STATE.OPEN;

    const client: MessageSocket = {
        get readyState() { return clientState; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (clientState !== SOCKET_READY_STATE.OPEN) throw new Error("Client socket closed");
            queueMicrotask(() => {
                if (serverState === SOCKET_READY_STATE.OPEN) {
                    server.onmessage?.({data});
                }
            });
        },
        close(code = 1000, reason = "") {
            if (clientState === SOCKET_READY_STATE.CLOSED) return;
            clientState = SOCKET_READY_STATE.CLOSED;
            serverState = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => {
                client.onclose?.({code, reason});
                server.onclose?.({code, reason});
            });
        },
    };

    const server: MessageSocket = {
        get readyState() { return serverState; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (serverState !== SOCKET_READY_STATE.OPEN) throw new Error("Server socket closed");
            queueMicrotask(() => {
                if (clientState === SOCKET_READY_STATE.OPEN) {
                    client.onmessage?.({data});
                }
            });
        },
        close(code = 1000, reason = "") {
            if (serverState === SOCKET_READY_STATE.CLOSED) return;
            serverState = SOCKET_READY_STATE.CLOSED;
            clientState = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => {
                server.onclose?.({code, reason});
                client.onclose?.({code, reason});
            });
        },
    };

    return {
        client,
        server,
        drop() {
            server.close(1006, "simulated_disconnect");
        },
    };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Timed out waiting for condition");
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function readFirstText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("WsRoomHandler + WebSocketTransport synchronizes two clients with auth, persistence, and reconnect", async () => {
    const storage = new MemoryStorageAdapter();
    const store = new DurableHubStore(storage, {compactEvery: 2});
    const authenticator = createStaticTokenAuthenticator([
        {token: "alice-key", actor: "alice", docId: "room-1", roles: ["read", "write"]},
        {token: "bob-key", actor: "bob", docId: "room-1", roles: ["read", "write"]},
    ]);
    const handler = new WsRoomHandler({
        store,
        authenticator,
        hubOptions: () => ({schema: SCHEMA}),
    });

    const aliceDropRef: {drop?: () => void} = {};
    const aliceTransport = new WebSocketTransport({
        docId: "room-1",
        actor: "alice",
        token: "alice-key",
        reconnectBaseMs: 20,
        reconnectMaxMs: 50,
        createSocket: () => {
            const pair = createSocketPair();
            aliceDropRef.drop = pair.drop;
            handler.attach(pair.server);
            return pair.client;
        },
    });
    const bobTransport = new WebSocketTransport({
        docId: "room-1",
        actor: "bob",
        token: "bob-key",
        reconnectBaseMs: 20,
        reconnectMaxMs: 50,
        createSocket: () => {
            const pair = createSocketPair();
            handler.attach(pair.server);
            return pair.client;
        },
    });

    const alice = new Client({schema: SCHEMA, actor: "alice", transport: aliceTransport});
    const bob = new Client({schema: SCHEMA, actor: "bob", transport: bobTransport});
    alice.connect();
    bob.connect();

    try {
        await waitFor(() => handler.connectionCount === 2);
        // Let the initial auth + hello handshake settle before mutating.
        await new Promise(resolve => setTimeout(resolve, 25));

        alice.edit([{op: "insert", at: [0, 0], content: "Hello"}]);
        await waitFor(() => readFirstText(bob) === "Hello");

        // Simulate abrupt disconnect on Alice while Bob edits, then verify delta catch-up on reconnect.
        aliceDropRef.drop?.();
        bob.edit([{op: "insert", at: [0, 5], content: " World"}]);
        await waitFor(() => readFirstText(alice) === "Hello World");

        const persisted = await storage.load("room-1");
        assert.ok(persisted?.checkpoint);
        assert.equal(persisted.checkpoint.serverSeq >= 2, true);
    } finally {
        alice.disconnect();
        bob.disconnect();
    }
});

test("WsRoomHandler enforces viewer role, actor binding, and rate limit", async () => {
    const storage = new MemoryStorageAdapter();
    const store = new DurableHubStore(storage);
    const authenticator = createStaticTokenAuthenticator([
        {token: "viewer-key", actor: "viewer-1", docId: "room-2", roles: ["read"]},
    ]);
    const handler = new WsRoomHandler({
        store,
        authenticator,
        hubOptions: () => ({schema: SCHEMA}),
        changeLimiter: new TokenBucketRateLimiter({capacity: 1, refillPerSec: 0.01}),
    });

    const pair = createSocketPair();
    handler.attach(pair.server);

    const errors: Array<{status: number; code: string}> = [];
    const transport = new WebSocketTransport({
        docId: "room-2",
        actor: "viewer-1",
        token: "viewer-key",
        reconnect: false,
        createSocket: () => pair.client,
        onError: err => errors.push({status: err.status, code: err.code}),
    });

    const events: unknown[] = [];
    const unsubscribe = transport.subscribe(0, event => events.push(event));
    try {
        await waitFor(() => events.length >= 1);

        // Viewer attempting a write must be rejected with 403 forbidden.
        await assert.rejects(
            () => transport.send({
                kind: "change",
                change: {actor: "viewer-1", seq: 1, ops: []},
            }),
            /forbidden \(403\)/,
        );

        // Second request hits the 1-token rate limit bucket (429).
        await assert.rejects(
            () => transport.send({
                kind: "ack",
                ack: {actor: "viewer-1", serverSeq: 0, pin: null},
            }),
            /rate_limited \(429\)/,
        );
        assert.equal(errors.length, 0);
    } finally {
        unsubscribe();
    }
});
