import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../../../packages/doc-sync/src/client/index.ts";
import {QuotaEnforcer, WebhookDispatcher, verifyWebhookSignature} from "../../../packages/doc-sync/src/server/index.ts";
import {WebSocketTransport} from "../../../packages/doc-sync/src/sync/index.ts";
import {parseCloudServerEnv} from "../src/env.ts";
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

test("cloud server serves Channel Desk HTML at /desk and tenant-scoped /v1/desk/overview", async () => {
    const webhooks = new WebhookDispatcher({
        subscriptions: [
            {
                id: "sub-acme",
                tenantId: "acme",
                projectId: "docs",
                url: "https://acme.example/hook",
                secret: "whsec_desk_test",
                events: ["thread.created"],
            },
        ],
        fetchImpl: async () => ({ok: true, status: 200}),
    });

    const app = await createCloudServer({
        jwtSecret: "cloud-desk-jwt-secret",
        apiKeys: [
            {key: "sk_live_acme", tenantId: "acme", projectId: "docs"},
            {key: "sk_live_globex", tenantId: "globex", projectId: "docs"},
            {key: "sk_admin_root", tenantId: "root", projectId: "ops", admin: true},
        ],
        webhooks,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        const htmlRes = await fetch(`${bound.url}/desk`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.equal(html.includes("DocSync Channel Desk"), true);
        assert.equal(html.includes("1-Line Widget Embed Generator"), true);

        const unauthRes = await fetch(`${bound.url}/v1/desk/overview`);
        assert.equal(unauthRes.status, 401);

        // Mint an acme token and create a thread to trigger a webhook delivery.
        const acmeAuth = (await (await fetch(`${bound.url}/v1/rooms/desk-doc/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
        })).json()) as {token: string};

        const createThreadRes = await fetch(`${bound.url}/v1/rooms/desk-doc/threads`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${acmeAuth.token}`},
            body: JSON.stringify({body: "Check desk metrics"}),
        });
        assert.equal(createThreadRes.status, 201);
        await waitFor(() => app.webhooks.listDeliveries({status: "delivered"}).length === 1);

        const acmeDeskRes = await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(acmeDeskRes.status, 200);
        const acmeDesk = (await acmeDeskRes.json()) as {
            status: string;
            tenant: {tenantId: string; projectId: string; admin: boolean};
            webhooks: {delivered: number; pending: number; deadLetters: number; recent: Array<{eventType: string}>};
        };
        assert.equal(acmeDesk.status, "ok");
        assert.equal(acmeDesk.tenant.tenantId, "acme");
        assert.equal(acmeDesk.tenant.admin, false);
        assert.equal(acmeDesk.webhooks.delivered, 1);
        assert.equal(acmeDesk.webhooks.recent[0].eventType, "thread.created");

        // Globex cannot see Acme's webhook deliveries.
        const globexDesk = (await (await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_globex"},
        })).json()) as {webhooks: {delivered: number}};
        assert.equal(globexDesk.webhooks.delivered, 0);

        // Admin key sees global summary across tenants.
        const adminDesk = (await (await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_admin_root"},
        })).json()) as {tenant: {admin: boolean}; webhooks: {delivered: number}};
        assert.equal(adminDesk.tenant.admin, true);
        assert.equal(adminDesk.webhooks.delivered, 1);
    } finally {
        await app.close();
    }
});

test("cloud server exposes tenant-scoped /v1/webhooks CRUD, quota enforcement, and signed test dispatch", async () => {
    const received: Array<{event: string; signature: string; body: string}> = [];
    const webhooks = new WebhookDispatcher({
        fetchImpl: async (_url, init) => {
            received.push({
                event: init.headers["x-doc-sync-event"],
                signature: init.headers["x-doc-sync-signature"],
                body: init.body,
            });
            return {ok: true, status: 200};
        },
    });
    const quota = new QuotaEnforcer({
        defaultPlan: "free",
        plans: {acme: {plan: "free", maxWebhooks: 1}},
    });

    const app = await createCloudServer({
        jwtSecret: "cloud-webhooks-crud-secret",
        apiKeys: [
            {key: "sk_live_acme", tenantId: "acme", projectId: "docs"},
            {key: "sk_live_globex", tenantId: "globex", projectId: "docs"},
        ],
        webhooks,
        quota,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        const createRes = await fetch(`${bound.url}/v1/webhooks`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({
                url: "https://acme.example/hook",
                secret: "whsec_acme_crud",
                events: ["thread.created", "thread.resolved"],
            }),
        });
        assert.equal(createRes.status, 201);
        const {subscription} = (await createRes.json()) as {
            subscription: {id: string; secretConfigured: boolean; secret?: string};
        };
        assert.equal(subscription.secretConfigured, true);
        assert.equal(subscription.secret, undefined);

        // Quota prevents registering a 2nd webhook on the free plan (maxWebhooks: 1).
        const secondRes = await fetch(`${bound.url}/v1/webhooks`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({
                url: "https://acme.example/hook2",
                secret: "whsec_acme_2",
                events: ["thread.created"],
            }),
        });
        assert.equal(secondRes.status, 429);

        // Globex cannot see Acme's webhook.
        const globexList = (await (await fetch(`${bound.url}/v1/webhooks`, {
            headers: {authorization: "Bearer sk_live_globex"},
        })).json()) as {subscriptions: unknown[]};
        assert.equal(globexList.subscriptions.length, 0);

        // Test dispatch delivers a signed event.
        const testRes = await fetch(`${bound.url}/v1/webhooks/${encodeURIComponent(subscription.id)}/test`, {
            method: "POST",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(testRes.status, 200);
        assert.equal(received.length, 1);
        assert.equal(received[0].event, "thread.created");
        assert.equal(await verifyWebhookSignature(received[0].body, received[0].signature, "whsec_acme_crud"), true);

        // Delete webhook and verify list is empty.
        const delRes = await fetch(`${bound.url}/v1/webhooks/${encodeURIComponent(subscription.id)}`, {
            method: "DELETE",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(delRes.status, 200);
        const acmeList = (await (await fetch(`${bound.url}/v1/webhooks`, {
            headers: {authorization: "Bearer sk_live_acme"},
        })).json()) as {subscriptions: unknown[]};
        assert.equal(acmeList.subscriptions.length, 0);
    } finally {
        await app.close();
    }
});

test("cloud server serves interactive /demo HTML and executes live AI agent stream & mention reply", async () => {
    const app = await createCloudServer();
    const bound = await app.listen(0, "127.0.0.1");

    const viewer = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "demo-room-live",
            actor: "alice",
            reconnect: false,
        }),
    });

    try {
        const demoRes = await fetch(`${bound.url}/demo`);
        assert.equal(demoRes.status, 200);
        const demoHtml = await demoRes.text();
        assert.equal(demoHtml.includes("DocSync Live SaaS Demo"), true);
        assert.equal(demoHtml.includes("registerDocSyncWidget"), true);

        viewer.connect();
        await waitFor(() => app.handler.connectionCount === 1);
        await new Promise(resolve => setTimeout(resolve, 30));

        const streamRes = await fetch(`${bound.url}/v1/demo/agent-stream`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({roomId: "demo-room-live", chunks: ["Hello ", "AI Demo!"]}),
        });
        assert.equal(streamRes.status, 200);
        await waitFor(() => readFirstText(viewer) === "Hello AI Demo!");

        // Create a thread mentioning @agent-copilot and trigger /v1/demo/agent-reply.
        const threadRes = await fetch(`${bound.url}/v1/rooms/demo-room-live/threads`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({actor: "alice", body: "Please check @agent-copilot"}),
        });
        assert.equal(threadRes.status, 201);

        const replyRes = await fetch(`${bound.url}/v1/demo/agent-reply`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({roomId: "demo-room-live"}),
        });
        assert.equal(replyRes.status, 200);
        const replyData = (await replyRes.json()) as {replies: Array<{actor: string}>};
        assert.equal(replyData.replies.length, 1);
        assert.equal(replyData.replies[0].actor, "agent-copilot");
    } finally {
        viewer.disconnect();
        await app.close();
    }
});

test("Channel Desk exposes live activeRooms in /v1/desk/overview and retries dead-letter webhooks via /v1/webhooks/deliveries/:id/retry", async () => {
    let shouldSucceed = false;
    const webhooks = new WebhookDispatcher({
        backoffMs: [],
        subscriptions: [
            {
                id: "sub-retry",
                tenantId: "acme",
                projectId: "docs",
                url: "https://acme.example/retry-hook",
                secret: "whsec_retry_test",
                events: ["thread.created"],
            },
        ],
        fetchImpl: async () => (shouldSucceed ? {ok: true, status: 200} : {ok: false, status: 503}),
    });

    const app = await createCloudServer({
        jwtSecret: "desk-upgrade-jwt-secret",
        apiKeys: [
            {key: "sk_live_acme", tenantId: "acme", projectId: "docs"},
            {key: "sk_live_globex", tenantId: "globex", projectId: "docs"},
        ],
        webhooks,
    });
    const bound = await app.listen(0, "127.0.0.1");

    const acmeAuth = (await (await fetch(`${bound.url}/v1/rooms/live-room-1/authorize`, {
        method: "POST",
        headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
        body: JSON.stringify({actor: "alice", roles: ["read", "write"]}),
    })).json()) as {token: string};

    const alice = new Client({
        schema: DEFAULT_CLOUD_SCHEMA,
        actor: "alice",
        transport: new WebSocketTransport({
            url: bound.wsUrl,
            docId: "live-room-1",
            actor: "alice",
            token: acmeAuth.token,
            reconnect: false,
        }),
    });

    try {
        const html = await (await fetch(`${bound.url}/desk`)).text();
        assert.equal(html.includes("Active Rooms"), true);
        assert.equal(html.includes("Interactive Thread Inbox"), true);
        assert.equal(html.includes("Auto-refresh (3s)"), true);
        assert.equal(html.includes("Live Preview"), true);

        alice.connect();
        await waitFor(() => app.handler.listActiveRooms({tenantId: "acme"}).length === 1);

        // Trigger a failing webhook -> lands in dead_letter immediately (backoffMs: []).
        const threadRes = await fetch(`${bound.url}/v1/rooms/live-room-1/threads`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: `Bearer ${acmeAuth.token}`},
            body: JSON.stringify({body: "Trigger DLQ"}),
        });
        assert.equal(threadRes.status, 201);
        await waitFor(() => app.webhooks.listDeliveries({status: "dead_letter"}).length === 1);

        const overview = (await (await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        })).json()) as {
            activeRooms: Array<{roomId: string; connections: number; actors: string[]}>;
            webhooks: {deadLetters: number; recent: Array<{id: string; status: string}>};
        };
        assert.equal(overview.activeRooms.length, 1);
        assert.equal(overview.activeRooms[0].roomId, "live-room-1");
        assert.equal(overview.activeRooms[0].connections, 1);
        assert.deepEqual(overview.activeRooms[0].actors, ["alice"]);
        assert.equal(overview.webhooks.deadLetters, 1);

        const dlqId = overview.webhooks.recent[0].id;

        // Globex cannot retry Acme's delivery.
        const forbiddenRetry = await fetch(`${bound.url}/v1/webhooks/deliveries/${encodeURIComponent(dlqId)}/retry`, {
            method: "POST",
            headers: {authorization: "Bearer sk_live_globex"},
        });
        assert.equal(forbiddenRetry.status, 404);

        // Recover endpoint and retry via Desk API.
        shouldSucceed = true;
        const retryRes = await fetch(`${bound.url}/v1/webhooks/deliveries/${encodeURIComponent(dlqId)}/retry`, {
            method: "POST",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(retryRes.status, 200);
        const retryData = (await retryRes.json()) as {delivery: {status: string; lastStatusCode: number}};
        assert.equal(retryData.delivery.status, "delivered");
        assert.equal(retryData.delivery.lastStatusCode, 200);
    } finally {
        alice.disconnect();
        await app.close();
    }
});

test("cloud server manages API keys (create, rotate, revoke) and records tenant-scoped audit logs", async () => {
    const app = await createCloudServer({
        jwtSecret: "keys-audit-jwt-secret",
        apiKeys: [
            {key: "sk_live_acme", tenantId: "acme", projectId: "docs"},
            {key: "sk_live_globex", tenantId: "globex", projectId: "docs"},
        ],
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        const html = await (await fetch(`${bound.url}/desk`)).text();
        assert.equal(html.includes("API Keys (Create / Rotate / Revoke)"), true);
        assert.equal(html.includes("Audit Log"), true);

        // Non-admin Acme creates a new key; attempting admin: true is ignored.
        const createRes = await fetch(`${bound.url}/v1/keys`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({name: "ci-runner", admin: true, tenantId: "globex"}),
        });
        assert.equal(createRes.status, 201);
        const created = (await createRes.json()) as {
            key: {id: string; name: string; tenantId: string; admin: boolean; prefix: string};
            rawKey: string;
        };
        assert.equal(created.key.tenantId, "acme");
        assert.equal(created.key.admin, false);
        assert.equal(created.rawKey.startsWith("sk_live_"), true);

        // New key immediately authenticates against Control Plane endpoints.
        const checkNewKey = await fetch(`${bound.url}/v1/keys`, {
            headers: {authorization: `Bearer ${created.rawKey}`},
        });
        assert.equal(checkNewKey.status, 200);

        // Rotate the new key: old rawKey immediately fails (401), rotated rawKey succeeds.
        const rotateRes = await fetch(`${bound.url}/v1/keys/${encodeURIComponent(created.key.id)}/rotate`, {
            method: "POST",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(rotateRes.status, 200);
        const rotated = (await rotateRes.json()) as {key: {id: string}; rawKey: string};

        const oldAfterRotate = await fetch(`${bound.url}/v1/keys`, {
            headers: {authorization: `Bearer ${created.rawKey}`},
        });
        assert.equal(oldAfterRotate.status, 401);

        const newAfterRotate = await fetch(`${bound.url}/v1/keys`, {
            headers: {authorization: `Bearer ${rotated.rawKey}`},
        });
        assert.equal(newAfterRotate.status, 200);

        // Globex cannot revoke Acme's rotated key.
        const crossTenantRevoke = await fetch(`${bound.url}/v1/keys/${encodeURIComponent(rotated.key.id)}`, {
            method: "DELETE",
            headers: {authorization: "Bearer sk_live_globex"},
        });
        assert.equal(crossTenantRevoke.status, 404);

        // Acme revokes the rotated key -> immediately returns 401.
        const revokeRes = await fetch(`${bound.url}/v1/keys/${encodeURIComponent(rotated.key.id)}`, {
            method: "DELETE",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(revokeRes.status, 200);
        const revokedCheck = await fetch(`${bound.url}/v1/keys`, {
            headers: {authorization: `Bearer ${rotated.rawKey}`},
        });
        assert.equal(revokedCheck.status, 401);

        // Audit log recorded api_key.created, api_key.rotated, api_key.revoked for Acme only.
        const acmeAudit = (await (await fetch(`${bound.url}/v1/audit-logs`, {
            headers: {authorization: "Bearer sk_live_acme"},
        })).json()) as {entries: Array<{action: string; tenantId: string}>};
        const actions = acmeAudit.entries.map(e => e.action);
        assert.equal(actions.includes("api_key.created"), true);
        assert.equal(actions.includes("api_key.rotated"), true);
        assert.equal(actions.includes("api_key.revoked"), true);

        const globexAudit = (await (await fetch(`${bound.url}/v1/audit-logs`, {
            headers: {authorization: "Bearer sk_live_globex"},
        })).json()) as {entries: unknown[]};
        assert.equal(globexAudit.entries.length, 0);
    } finally {
        await app.close();
    }
});

test("Channel Desk login/logout issues HttpOnly session cookies, authenticates Control Plane APIs, and invalidates on key revocation", async () => {
    const app = await createCloudServer({
        jwtSecret: "desk-session-jwt-secret",
        sessionSecret: "desk-cookie-hmac-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        const html = await (await fetch(`${bound.url}/desk`)).text();
        assert.equal(html.includes("Sign In"), true);
        assert.equal(html.includes("Sign Out"), true);

        // Signed-out session check returns authenticated: false.
        const unauthSession = (await (await fetch(`${bound.url}/v1/desk/session`)).json()) as {
            authenticated: boolean;
            mode: string;
        };
        assert.equal(unauthSession.authenticated, false);
        assert.equal(unauthSession.mode, "session");

        // Invalid key is rejected.
        const badLogin = await fetch(`${bound.url}/v1/desk/login`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({apiKey: "sk_wrong"}),
        });
        assert.equal(badLogin.status, 401);

        // Mint a secondary key so we can test revocation invalidating its cookie session.
        const created = (await (await fetch(`${bound.url}/v1/keys`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({name: "desk-operator"}),
        })).json()) as {key: {id: string}; rawKey: string};

        // Sign in with the secondary key -> receives HttpOnly SameSite=Lax cookie.
        const loginRes = await fetch(`${bound.url}/v1/desk/login`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({apiKey: created.rawKey}),
        });
        assert.equal(loginRes.status, 200);
        const setCookie = loginRes.headers.get("set-cookie") ?? "";
        assert.equal(setCookie.includes("doc_sync_desk_session="), true);
        assert.equal(setCookie.includes("HttpOnly"), true);
        assert.equal(setCookie.includes("SameSite=Lax"), true);
        const cookieHeader = setCookie.split(";")[0];

        // Cookie-only requests (zero Authorization header) succeed across session, overview, keys, authorize, and audit logs.
        const sessionRes = await fetch(`${bound.url}/v1/desk/session`, {headers: {cookie: cookieHeader}});
        const sessionData = (await sessionRes.json()) as {authenticated: boolean; session: {tenantId: string; name: string}};
        assert.equal(sessionData.authenticated, true);
        assert.equal(sessionData.session.tenantId, "acme");
        assert.equal(sessionData.session.name, "desk-operator");

        const overviewRes = await fetch(`${bound.url}/v1/desk/overview`, {headers: {cookie: cookieHeader}});
        assert.equal(overviewRes.status, 200);

        const roomAuthRes = await fetch(`${bound.url}/v1/rooms/cookie-room/authorize`, {
            method: "POST",
            headers: {"content-type": "application/json", cookie: cookieHeader},
            body: JSON.stringify({actor: "desk-admin", roles: ["read", "write"]}),
        });
        assert.equal(roomAuthRes.status, 200);

        const auditRes = await fetch(`${bound.url}/v1/audit-logs?action=desk.login`, {headers: {cookie: cookieHeader}});
        assert.equal(auditRes.status, 200);
        const auditData = (await auditRes.json()) as {entries: Array<{action: string}>};
        assert.equal(auditData.entries.length, 1);
        assert.equal(auditData.entries[0].action, "desk.login");

        // Revoking the backing API key immediately invalidates the Desk session cookie.
        const revokeRes = await fetch(`${bound.url}/v1/keys/${encodeURIComponent(created.key.id)}`, {
            method: "DELETE",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(revokeRes.status, 200);

        const afterRevoke = await fetch(`${bound.url}/v1/desk/overview`, {headers: {cookie: cookieHeader}});
        assert.equal(afterRevoke.status, 401);

        // Logout clears cookie with Max-Age=0.
        const logoutRes = await fetch(`${bound.url}/v1/desk/logout`, {
            method: "POST",
            headers: {cookie: cookieHeader},
        });
        assert.equal(logoutRes.status, 200);
        const clearCookie = logoutRes.headers.get("set-cookie") ?? "";
        assert.equal(clearCookie.includes("Max-Age=0"), true);
    } finally {
        await app.close();
    }
});

test("parseCloudServerEnv parses SESSION_SECRET, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_MAP, STRIPE_PORTAL_URL, and DOC_SYNC_DEFAULT_PLAN", () => {
    const parsed = parseCloudServerEnv({
        PORT: "9090",
        HOST: "127.0.0.1",
        DOC_SYNC_JWT_SECRET: "jwt-secret",
        DOC_SYNC_SESSION_SECRET: "session-secret",
        STRIPE_WEBHOOK_SECRET: "whsec_env_test",
        STRIPE_PRICE_MAP: JSON.stringify({price_starter: "starter", price_pro: "pro"}),
        STRIPE_PORTAL_URL: "https://billing.stripe.com/p/login/test_portal",
        DOC_SYNC_DEFAULT_PLAN: "starter",
        DOC_SYNC_API_KEYS: JSON.stringify([{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}]),
        COMPACT_EVERY: "32",
    });
    assert.equal(parsed.port, 9090);
    assert.equal(parsed.host, "127.0.0.1");
    assert.equal(parsed.options.sessionSecret, "session-secret");
    assert.equal(parsed.options.stripeWebhookSecret, "whsec_env_test");
    assert.deepEqual(parsed.options.stripePriceToPlan, {price_starter: "starter", price_pro: "pro"});
    assert.equal(parsed.options.stripePortalUrl, "https://billing.stripe.com/p/login/test_portal");
    assert.equal(parsed.options.quota?.getQuota("any-tenant").plan, "starter");
    assert.equal(parsed.options.compactEvery, 32);

    assert.throws(
        () => parseCloudServerEnv({STRIPE_PRICE_MAP: JSON.stringify({price_bad: "platinum"})}),
        /free\|starter\|pro\|enterprise/,
    );
});

test("Channel Desk exposes usage time-series, webhook delivery payload inspector, and Stripe Customer Portal session", async () => {
    const webhooks = new WebhookDispatcher({
        fetchImpl: async () => ({ok: true, status: 200}),
    });
    const app = await createCloudServer({
        jwtSecret: "desk-upgrade-secret",
        apiKeys: [
            {key: "sk_live_acme", tenantId: "acme", projectId: "docs"},
            {key: "sk_live_globex", tenantId: "globex", projectId: "docs"},
        ],
        quota: new QuotaEnforcer({defaultPlan: "starter"}),
        stripePortalUrl: "https://billing.stripe.com/p/login/acme_portal",
        webhooks,
    });
    const bound = await app.listen(0, "127.0.0.1");

    try {
        // Desk HTML renders SVG chart, webhook payload inspector, and Stripe Portal CTA.
        const html = await (await fetch(`${bound.url}/desk`)).text();
        assert.equal(html.includes('id="usageChartSvg"'), true);
        assert.equal(html.includes('id="deliveryInspector"'), true);
        assert.equal(html.includes('id="stripePortalBtn"'), true);

        // Create and test a webhook subscription to generate a delivery with payload.
        const createSub = await fetch(`${bound.url}/v1/webhooks`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({
                url: "https://acme.example/hooks/docsync",
                secret: "whsec_acme_test",
                events: ["thread.created"],
            }),
        });
        assert.equal(createSub.status, 201);
        const {subscription} = (await createSub.json()) as {subscription: {id: string}};

        const testRes = await fetch(`${bound.url}/v1/webhooks/${encodeURIComponent(subscription.id)}/test`, {
            method: "POST",
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(testRes.status, 200);

        // Overview surfaces billing portal config and enriched delivery payload.
        const overviewRes = await fetch(`${bound.url}/v1/desk/overview`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(overviewRes.status, 200);
        const overview = (await overviewRes.json()) as {
            billing: {portalConfigured: boolean; portalUrl: string | null};
            webhooks: {recent: Array<{id: string; url: string; payload: {type: string; data: {test?: boolean}}}>};
        };
        assert.equal(overview.billing.portalConfigured, true);
        assert.equal(overview.billing.portalUrl, "https://billing.stripe.com/p/login/acme_portal");
        assert.equal(overview.webhooks.recent.length, 1);
        assert.equal(overview.webhooks.recent[0].url, "https://acme.example/hooks/docsync");
        assert.equal(overview.webhooks.recent[0].payload.data.test, true);

        // Delivery detail endpoint is tenant-scoped.
        const deliveryId = overview.webhooks.recent[0].id;
        const detailOk = await fetch(`${bound.url}/v1/webhooks/deliveries/${encodeURIComponent(deliveryId)}`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        assert.equal(detailOk.status, 200);
        const detailBody = (await detailOk.json()) as {delivery: {id: string; event: {tenantId: string}}};
        assert.equal(detailBody.delivery.id, deliveryId);
        assert.equal(detailBody.delivery.event.tenantId, "acme");

        const detailForbidden = await fetch(`${bound.url}/v1/webhooks/deliveries/${encodeURIComponent(deliveryId)}`, {
            headers: {authorization: "Bearer sk_live_globex"},
        });
        assert.equal(detailForbidden.status, 404);

        // Stripe Customer Portal session appends tenant client_reference_id & records audit log.
        const portalRes = await fetch(`${bound.url}/v1/billing/portal-session`, {
            method: "POST",
            headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
            body: JSON.stringify({prefilledEmail: "billing@acme.example"}),
        });
        assert.equal(portalRes.status, 200);
        const portal = (await portalRes.json()) as {url: string; tenantId: string; plan: string};
        assert.equal(portal.tenantId, "acme");
        assert.equal(portal.plan, "starter");
        assert.equal(portal.url.includes("client_reference_id=acme%3Adocs"), true);
        assert.equal(portal.url.includes("prefilled_email=billing%40acme.example"), true);

        const auditRes = await fetch(`${bound.url}/v1/audit-logs?action=billing.portal_opened`, {
            headers: {authorization: "Bearer sk_live_acme"},
        });
        const auditData = (await auditRes.json()) as {entries: Array<{action: string}>};
        assert.equal(auditData.entries.length, 1);
        assert.equal(auditData.entries[0].action, "billing.portal_opened");
    } finally {
        await app.close();
    }
});
