import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../../../packages/doc-sync/src/client/index.ts";
import {WebhookDispatcher, verifyWebhookSignature} from "../../../packages/doc-sync/src/server/index.ts";
import {WebSocketTransport} from "../../../packages/doc-sync/src/sync/index.ts";
import {createCloudServer, DEFAULT_CLOUD_SCHEMA} from "../src/server.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error("Timed out waiting for condition");
        }
        await new Promise(resolve => setTimeout(resolve, 15));
    }
}

function readFirstText(client: Client): string {
    const run = client.model().children?.[0]?.runs?.[0];
    return run && "text" in run ? run.text : "";
}

test("cloud server serves /healthz, playground HTML, and live multi-client WebSocket CRDT sync", async () => {
    const app = await createCloudServer({
        compactEvery: 2,
        tokens: [
            {token: "alice-secret", actor: "alice", docId: "cloud-room", roles: ["read", "write"]},
            {token: "bob-secret", actor: "bob", docId: "cloud-room", roles: ["read", "write"]},
        ],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const alice = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "cloud-room",
            actor: "alice",
            token: "alice-secret",
            reconnect: false,
        }),
    });
    const bob = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "bob",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "cloud-room",
            actor: "bob",
            token: "bob-secret",
            reconnect: false,
        }),
    });

    try {
        const healthRes = await fetch(`${bound.url}/healthz`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as {status: string; storage: string; authMode: string; authEnabled: boolean; connections: number};
        assert.equal(health.status, "ok");
        assert.equal(health.storage, "memory");
        assert.equal(health.authMode, "static");
        assert.equal(health.authEnabled, true);

        const pageRes = await fetch(`${bound.url}/`);
        assert.equal(pageRes.status, 200);
        const html = await pageRes.text();
        assert.equal(html.includes("DocSync Cloud Test"), true);

        alice.connect();
        bob.connect();

        await waitFor(() => app.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        alice.edit([{op: "insert", at: [0, 0], content: "Hello from cloud"}]);
        await waitFor(() => readFirstText(bob) === "Hello from cloud");

        bob.edit([{op: "insert", at: [0, 16], content: " WS!"}]);
        await waitFor(() => readFirstText(alice) === "Hello from cloud WS!");

        const healthAfter = (await (await fetch(`${bound.url}/healthz`)).json()) as {connections: number};
        assert.equal(healthAfter.connections, 2);
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("cloud server mints multi-tenant Room JWTs via /v1/rooms/:id/authorize and scopes /v1/usage per tenant", async () => {
    const app = await createCloudServer({
        jwtSecret: "cloud-hs256-test-signing-key",
        jwtIssuer: "doc-sync-cloud",
        apiKeys: [
            {key: "sk_live_acme", tenantId: "acme", projectId: "docs"},
            {key: "sk_live_globex", tenantId: "globex", projectId: "docs"},
        ],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const badAuth = await fetch(`${bound.url}/v1/rooms/shared-doc/authorize`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: "Bearer sk_invalid"},
        body: JSON.stringify({actor: "alice"}),
    });
    assert.equal(badAuth.status, 401);

    const acmeRes = await fetch(`${bound.url}/v1/rooms/shared-doc/authorize`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
        body: JSON.stringify({actor: "alice", roles: ["read", "write"], ttlSec: 300}),
    });
    assert.equal(acmeRes.status, 200);
    const acmeAuth = (await acmeRes.json()) as {token: string; scopedRoomId: string};
    assert.equal(acmeAuth.scopedRoomId, "acme:docs:shared-doc");

    const globexRes = await fetch(`${bound.url}/v1/rooms/shared-doc/authorize`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: "Bearer sk_live_globex"},
        body: JSON.stringify({actor: "bob", roles: ["read", "write"], ttlSec: 300}),
    });
    assert.equal(globexRes.status, 200);
    const globexAuth = (await globexRes.json()) as {token: string; scopedRoomId: string};
    assert.equal(globexAuth.scopedRoomId, "globex:docs:shared-doc");

    const alice = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "shared-doc",
            actor: "alice",
            token: acmeAuth.token,
            reconnect: false,
        }),
    });
    const bob = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "bob",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "shared-doc",
            actor: "bob",
            token: globexAuth.token,
            reconnect: false,
        }),
    });

    try {
        alice.connect();
        bob.connect();
        await waitFor(() => app.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        alice.edit([{op: "insert", at: [0, 0], content: "Acme private"}]);
        bob.edit([{op: "insert", at: [0, 0], content: "Globex private"}]);
        await new Promise(resolve => setTimeout(resolve, 60));

        assert.equal(readFirstText(alice), "Acme private");
        assert.equal(readFirstText(bob), "Globex private");

        const usageRes = await fetch(`${bound.url}/v1/usage`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(usageRes.status, 200);
        const usage = (await usageRes.json()) as {
            buckets: Array<{tenantId: string; projectId: string; peakConnections: number; activeRooms: number; changesSubmitted: number; opsSubmitted: number}>;
            liveConnections: number;
        };
        assert.equal(usage.liveConnections, 1);
        assert.equal(usage.buckets.length, 1);
        assert.equal(usage.buckets[0].tenantId, "acme");
        assert.equal(usage.buckets[0].peakConnections, 1);
        assert.equal(usage.buckets[0].activeRooms, 1);
        assert.equal(usage.buckets[0].changesSubmitted, 1);
        assert.equal(usage.buckets[0].opsSubmitted >= 1, true);
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("cloud server exposes anchor-bound /v1/rooms/:id/threads REST API and dispatches signed webhooks", async () => {
    const delivered: Array<{event: string; signature: string; body: string}> = [];
    const webhooks = new WebhookDispatcher({
        subscriptions: [
            {
                id: "sub-acme",
                tenantId: "acme",
                projectId: "docs",
                url: "https://acme.example/hook",
                secret: "whsec_acme_live",
                events: ["thread.created", "comment.created", "thread.resolved"],
            },
        ],
        fetchImpl: async (_url, init) => {
            delivered.push({
                event: init.headers["x-doc-sync-event"],
                signature: init.headers["x-doc-sync-signature"],
                body: init.body,
            });
            return {ok: true, status: 200};
        },
    });

    const app = await createCloudServer({
        jwtSecret: "cloud-threads-jwt-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
        webhooks,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        // Alice has read-only document role, yet can create anchor-bound comment threads.
        const aliceAuth = (await (await fetch(`${bound.url}/v1/rooms/spec-1/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor: "alice", roles: ["read"]}),
        })).json()) as {token: string};
        const bobAuth = (await (await fetch(`${bound.url}/v1/rooms/spec-1/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor: "bob", roles: ["read", "write"]}),
        })).json()) as {token: string};

        const createRes = await fetch(`${bound.url}/v1/rooms/spec-1/threads`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${aliceAuth.token}`},
            body: JSON.stringify({
                body: "Review intro @bob",
                anchor: {anchor: "A@1", focus: "A@5"},
            }),
        });
        assert.equal(createRes.status, 201);
        const {thread} = (await createRes.json()) as {thread: {id: string; anchor: {anchor: string; focus: string}}};
        assert.deepEqual(thread.anchor, {anchor: "A@1", focus: "A@5"});

        const replyRes = await fetch(`${bound.url}/v1/rooms/spec-1/threads/${thread.id}/comments`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${bobAuth.token}`},
            body: JSON.stringify({body: "Done @alice"}),
        });
        assert.equal(replyRes.status, 201);

        const resolveRes = await fetch(`${bound.url}/v1/rooms/spec-1/threads/${thread.id}`, {
            method: "PATCH",
            headers: {"content-type": "application/json", authorization: `Bearer ${bobAuth.token}`},
            body: JSON.stringify({status: "resolved"}),
        });
        assert.equal(resolveRes.status, 200);

        const listRes = await fetch(`${bound.url}/v1/rooms/spec-1/threads?status=resolved`, {
            headers: {authorization: `Bearer ${aliceAuth.token}`},
        });
        assert.equal(listRes.status, 200);
        const listed = (await listRes.json()) as {threads: Array<{id: string; status: string; comments: unknown[]}>};
        assert.equal(listed.threads.length, 1);
        assert.equal(listed.threads[0].comments.length, 2);

        await waitFor(() => delivered.length === 3);
        assert.deepEqual(delivered.map(d => d.event), ["thread.created", "comment.created", "thread.resolved"]);
        for (const item of delivered) {
            const valid = await verifyWebhookSignature(item.body, item.signature, "whsec_acme_live");
            assert.equal(valid, true);
        }
    } finally {
        await app.close();
    }
});
