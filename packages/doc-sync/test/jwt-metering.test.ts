import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../src/client/index.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {
    DurableHubStore,
    MemoryStorageAdapter,
    WsRoomHandler,
} from "../src/server/index.ts";
import {
    UsageMeter,
    createJwtAuthenticator,
    formatScopedDocId,
    signRoomJwt,
    verifyRoomJwt,
} from "../../doc-sync-cloud/src/index.ts";
import type {UsageRollupBucket} from "../../doc-sync-cloud/src/index.ts";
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

function createSocketPair(): {client: MessageSocket; server: MessageSocket} {
    let state: number = SOCKET_READY_STATE.OPEN;
    const client: MessageSocket = {
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) server.onmessage?.({data}); });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => { client.onclose?.({code, reason}); server.onclose?.({code, reason}); });
        },
    };
    const server: MessageSocket = {
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) client.onmessage?.({data}); });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => { server.onclose?.({code, reason}); client.onclose?.({code, reason}); });
        },
    };
    return {client, server};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error("Timed out");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function readFirstText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("signRoomJwt and verifyRoomJwt support HS256 signing, kid rotation, expiry, and tamper rejection", async () => {
    const secrets = {k1: "secret-key-one", k2: "secret-key-two"};
    const baseSec = 1_700_000_000;

    const signed = await signRoomJwt({
        secret: secrets.k2,
        kid: "k2",
        issuer: "doc-sync-cloud",
        actor: "alice",
        tenantId: "acme",
        projectId: "docs",
        roomId: "room-42",
        roles: ["read", "write"],
        ttlSec: 300,
        nowSec: baseSec,
    });
    assert.equal(signed.scopedDocId, "acme:docs:room-42");

    const verified = await verifyRoomJwt(signed.token, {
        secrets,
        issuer: "doc-sync-cloud",
        nowSec: () => baseSec + 60,
    });
    assert.ok(verified);
    assert.equal(verified.sub, "alice");
    assert.equal(verified.tid, "acme");
    assert.equal(verified.pid, "docs");
    assert.equal(verified.rid, "room-42");
    assert.deepEqual(verified.roles, ["read", "write"]);

    // Expired token is rejected.
    const expired = await verifyRoomJwt(signed.token, {
        secrets,
        issuer: "doc-sync-cloud",
        nowSec: () => baseSec + 310,
    });
    assert.equal(expired, null);

    // Wrong issuer is rejected.
    const wrongIssuer = await verifyRoomJwt(signed.token, {
        secrets,
        issuer: "other-issuer",
        nowSec: () => baseSec + 10,
    });
    assert.equal(wrongIssuer, null);

    // Tampered payload is rejected.
    const [h, p, s] = signed.token.split(".");
    const tamperedPayload = p.slice(0, -1) + (p.endsWith("A") ? "B" : "A");
    const tampered = await verifyRoomJwt(`${h}.${tamperedPayload}.${s}`, {
        secrets,
        issuer: "doc-sync-cloud",
        nowSec: () => baseSec + 10,
    });
    assert.equal(tampered, null);
});

test("createJwtAuthenticator isolates identical room names across tenants and records UsageMeter metrics", async () => {
    const secret = "shared-hs256-signing-secret";
    const flushed: UsageRollupBucket[] = [];
    const meter = new UsageMeter({
        now: () => 1_700_000_040_000,
        sink: {flush: buckets => { flushed.push(...buckets); }},
    });
    const storage = new MemoryStorageAdapter();
    const store = new DurableHubStore(storage);
    const handler = new WsRoomHandler({
        store,
        authenticator: createJwtAuthenticator({secret, issuer: "doc-sync"}),
        hubOptions: () => ({schema: SCHEMA}),
        meter,
    });

    const acmeToken = (await signRoomJwt({
        secret,
        issuer: "doc-sync",
        actor: "alice",
        tenantId: "acme",
        projectId: "app",
        roomId: "shared-room",
        roles: ["read", "write"],
    })).token;
    const globexToken = (await signRoomJwt({
        secret,
        issuer: "doc-sync",
        actor: "bob",
        tenantId: "globex",
        projectId: "app",
        roomId: "shared-room",
        roles: ["read", "write"],
    })).token;

    const acmeClient = new Client({
        schema: SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            docId: "shared-room",
            actor: "alice",
            token: acmeToken,
            reconnect: false,
            createSocket: () => {
                const pair = createSocketPair();
                handler.attach(pair.server);
                return pair.client;
            },
        }),
    });
    const globexClient = new Client({
        schema: SCHEMA,
        actor: "bob",
        transport: new WebSocketTransport({
            docId: "shared-room",
            actor: "bob",
            token: globexToken,
            reconnect: false,
            createSocket: () => {
                const pair = createSocketPair();
                handler.attach(pair.server);
                return pair.client;
            },
        }),
    });

    try {
        acmeClient.connect();
        globexClient.connect();
        await waitFor(() => handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 25));

        acmeClient.edit([{op: "insert", at: [0, 0], content: "Acme secret"}]);
        globexClient.edit([{op: "insert", at: [0, 0], content: "Globex data"}]);
        await new Promise(resolve => setTimeout(resolve, 40));

        // Despite using the same logical roomId ("shared-room"), tenants are strictly isolated.
        assert.equal(readFirstText(acmeClient), "Acme secret");
        assert.equal(readFirstText(globexClient), "Globex data");

        assert.ok(await storage.load(formatScopedDocId("acme", "app", "shared-room")));
        assert.ok(await storage.load(formatScopedDocId("globex", "app", "shared-room")));

        const rollups = await meter.flush();
        assert.equal(rollups.length, 2);
        assert.equal(flushed.length, 2);
        const acmeBucket = flushed.find(b => b.tenantId === "acme");
        assert.ok(acmeBucket);
        assert.equal(acmeBucket.peakConnections, 1);
        assert.equal(acmeBucket.activeRooms, 1);
        assert.equal(acmeBucket.changesSubmitted, 1);
        assert.equal(acmeBucket.opsSubmitted >= 1, true);
    } finally {
        acmeClient.disconnect();
        globexClient.disconnect();
    }
});

test("UsageMeter retains buffered metrics when UsageSink.flush fails", async () => {
    let shouldFail = true;
    const delivered: UsageRollupBucket[] = [];
    const meter = new UsageMeter({
        now: () => 1_700_000_040_000,
        sink: {
            async flush(buckets) {
                if (shouldFail) throw new Error("transient_db_error");
                delivered.push(...buckets);
            },
        },
    });

    meter.recordConnectionOpen("acme", "p1", "acme:p1:r1");
    meter.recordOps("acme", "p1", "acme:p1:r1", 5);
    meter.recordStorageBytes("acme", "p1", 2048);

    await assert.rejects(() => meter.flush(), /transient_db_error/);
    // Metrics were restored into memory after sink failure.
    assert.equal(meter.snapshot().length, 1);
    assert.equal(meter.snapshot()[0].opsSubmitted, 5);

    shouldFail = false;
    await meter.flush();
    assert.equal(meter.snapshot().length, 0);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].storageBytes, 2048);
});
