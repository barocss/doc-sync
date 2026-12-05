import test from "node:test";
import assert from "node:assert/strict";
import {Client} from "../../../packages/doc-sync/src/client/index.ts";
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
        const health = (await healthRes.json()) as {status: string; storage: string; authEnabled: boolean; connections: number};
        assert.equal(health.status, "ok");
        assert.equal(health.storage, "memory");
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
