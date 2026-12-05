import test from "node:test";
import assert from "node:assert/strict";
import {createCloudServer} from "../../../apps/cloud-server/src/server.ts";
import {DocSyncWidgetController, renderEmbedSnippet} from "../src/index.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
        await new Promise(resolve => setTimeout(resolve, 15));
    }
}

test("renderEmbedSnippet produces escaped one-line <doc-sync-editor> HTML", () => {
    const html = renderEmbedSnippet({
        scriptUrl: "https://cdn.example/widget/v1.js",
        serverUrl: "https://sync.example",
        roomId: "contract-1",
        authEndpoint: "/api/docsync-token",
        theme: "dark",
        features: ["presence", "threads"],
    });
    assert.equal(html.includes('<script type="module" src="https://cdn.example/widget/v1.js"></script>'), true);
    assert.equal(html.includes('server-url="https://sync.example"'), true);
    assert.equal(html.includes('room-id="contract-1"'), true);
    assert.equal(html.includes('auth-endpoint="/api/docsync-token"'), true);
    assert.equal(html.includes('features="presence,threads"'), true);
});

test("DocSyncWidgetController synchronizes edits and anchor threads across two widgets via delegated Room JWT", async () => {
    const app = await createCloudServer({
        jwtSecret: "widget-test-hs256-secret",
        apiKeys: [{key: "sk_live_acme", tenantId: "acme", projectId: "docs"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    // Simulate a customer backend authEndpoint that calls /v1/rooms/:id/authorize using its server API key.
    const customerAuthFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://customer.local/api/docsync-token") {
            const payload = JSON.parse(String(init?.body ?? "{}")) as {roomId: string; actor: string};
            return fetch(`${bound.url}/v1/rooms/${encodeURIComponent(payload.roomId)}/authorize`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: "Bearer sk_live_acme"},
                body: JSON.stringify({actor: payload.actor, roles: ["read", "write"]}),
            });
        }
        return fetch(input, init);
    };

    const alice = new DocSyncWidgetController({
        serverUrl: bound.url,
        roomId: "widget-room",
        actor: "alice",
        actorName: "Alice",
        authEndpoint: "https://customer.local/api/docsync-token",
        fetchImpl: customerAuthFetch,
    });
    const bob = new DocSyncWidgetController({
        serverUrl: bound.url,
        roomId: "widget-room",
        actor: "bob",
        actorName: "Bob",
        authEndpoint: "https://customer.local/api/docsync-token",
        fetchImpl: customerAuthFetch,
    });

    try {
        alice.connect();
        bob.connect();
        await waitFor(() => app.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        alice.applyTextDiff("Hello Widget");
        await waitFor(() => bob.getState().text === "Hello Widget");

        bob.applyTextDiff("Hello Widget World!");
        await waitFor(() => alice.getState().text === "Hello Widget World!");

        // Create, reply, and resolve an anchor-bound thread through the widget controller.
        const created = await alice.createThread("Nice intro @bob", {anchor: "sel:0", focus: "sel:5"});
        assert.equal(created.status, "open");
        assert.deepEqual(created.anchor, {anchor: "sel:0", focus: "sel:5"});

        await bob.addComment(created.id, "Thanks @alice!");
        await bob.setThreadStatus(created.id, "resolved");

        const refreshed = await alice.refreshThreads("resolved");
        assert.equal(refreshed.length, 1);
        assert.equal(refreshed[0].comments.length, 2);
        assert.equal(refreshed[0].status, "resolved");
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});
