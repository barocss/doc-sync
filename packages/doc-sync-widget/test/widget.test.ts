import test from "node:test";
import assert from "node:assert/strict";
import {createCloudServer} from "../../../apps/cloud-server/src/server.ts";
import {
    DocSyncCanvasController,
    DocSyncSheetController,
    DocSyncWidgetController,
    createDocSyncAiClient,
    evaluateSheetFormula,
    renderEmbedSnippet,
} from "../src/index.ts";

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

test("DocSyncWidgetController syncs Rich-Text marks, Undo/Redo, and real CRDT selection anchors across concurrent edits", async () => {
    const app = await createCloudServer();
    const bound = await app.listen(0, "127.0.0.1");

    const alice = new DocSyncWidgetController({serverUrl: bound.url, roomId: "rt-room", actor: "alice"});
    const bob = new DocSyncWidgetController({serverUrl: bound.url, roomId: "rt-room", actor: "bob"});

    try {
        alice.connect();
        bob.connect();
        await waitFor(() => app.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        alice.applyTextDiff("Hello collaborative world");
        await waitFor(() => bob.getState().text === "Hello collaborative world");

        // Bold "collaborative" (offsets 6..19) and verify Bob receives formatted runs.
        const applied = alice.toggleMark("bold", 6, 19);
        assert.equal(applied, true);
        await waitFor(() => bob.getState().runs.some(r => r.text === "collaborative" && r.marks.includes("bold")));
        assert.equal(bob.isMarkActive("bold", 6, 19), true);

        // Capture a real CRDT anchor on "world" (offsets 20..25), then insert text BEFORE it.
        const anchor = alice.captureAnchorRange(20, 25);
        assert.notEqual(anchor, null);

        bob.applyTextDiff("Intro: Hello collaborative world");
        await waitFor(() => alice.getState().text === "Intro: Hello collaborative world");

        // The CRDT anchor shifts automatically from 20..25 to 27..32 ("world")!
        const resolved = alice.resolveAnchorRange(anchor);
        assert.notEqual(resolved, null);
        assert.equal(alice.getState().text.slice(resolved!.start, resolved!.end), "world");

        // Undo Alice's bold mark and verify it reverts on Bob as well.
        assert.equal(alice.getState().canUndo, true);
        alice.undo();
        await waitFor(() => bob.isMarkActive("bold", 13, 26) === false);

        alice.redo();
        await waitFor(() => bob.isMarkActive("bold", 13, 26) === true);
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("DocSyncWidgetController supports offline-p2p local mode without a cloud server", () => {
    const localWidget = new DocSyncWidgetController({
        roomId: "offline-note",
        actor: "solo",
        features: ["offline-p2p"],
    });

    try {
        localWidget.connect();
        assert.equal(localWidget.getState().mode, "offline-p2p");
        assert.equal(localWidget.getState().status, "synced");

        localWidget.applyTextDiff("Local draft");
        assert.equal(localWidget.getState().text, "Local draft");

        localWidget.toggleMark("italic", 0, 5);
        assert.equal(localWidget.isMarkActive("italic", 0, 5), true);

        localWidget.undo();
        assert.equal(localWidget.isMarkActive("italic", 0, 5), false);
    } finally {
        localWidget.disconnect();
    }
});

test("DocSyncWidgetController reviews AI proposals and syncs accepted Track-Changes diffs across widgets", async () => {
    const app = await createCloudServer();
    const bound = await app.listen(0, "127.0.0.1");

    const alice = new DocSyncWidgetController({
        serverUrl: bound.url,
        roomId: "ai-proposal-room",
        actor: "alice",
        features: ["presence", "threads", "proposals"],
    });
    const bob = new DocSyncWidgetController({
        serverUrl: bound.url,
        roomId: "ai-proposal-room",
        actor: "bob",
        features: ["presence", "threads", "proposals"],
    });

    try {
        alice.connect();
        bob.connect();
        await waitFor(() => app.handler.connectionCount === 2);
        await new Promise(resolve => setTimeout(resolve, 40));

        alice.applyTextDiff("Our old sync engine works.");
        await waitFor(() => bob.getState().text === "Our old sync engine works.");

        // AI Copilot proposes a replacement via /v1/demo/agent-propose
        const propRes = await fetch(`${bound.url}/v1/demo/agent-propose`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: JSON.stringify({
                roomId: "ai-proposal-room",
                originalText: "old sync engine",
                proposedText: "AI-native CRDT engine",
                rationale: "Highlight AI-native CRDT architecture",
            }),
        });
        assert.equal(propRes.status, 201);
        const {proposal} = (await propRes.json()) as {proposal: {id: string}};

        const pending = await alice.refreshProposals("pending");
        assert.equal(pending.length, 1);
        assert.equal(pending[0].id, proposal.id);

        // Alice accepts the AI proposal -> diff applies atomically and syncs to Bob!
        const accepted = await alice.acceptProposal(proposal.id, "Ship it!");
        assert.equal(accepted.status, "accepted");
        await waitFor(() => bob.getState().text === "Our AI-native CRDT engine works.");

        // Alice saves a named snapshot, modifies the doc, then 1-click restores -> Bob time-travels too!
        const snap = await alice.createVersion("Before major rewrite");
        assert.equal(snap.label, "Before major rewrite");
        alice.applyTextDiff("Experimental broken rewrite");
        await waitFor(() => bob.getState().text === "Experimental broken rewrite");

        await alice.restoreVersion(snap.id);
        await waitFor(() => bob.getState().text === "Our AI-native CRDT engine works.");
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("createDocSyncAiClient provides headless Ask AI, proposals, revert, leases, runs, and versions via delegated auth", async () => {
    const app = await createCloudServer({
        jwtSecret: "headless-ai-client-secret",
        apiKeys: [{key: "sk_live_headless", tenantId: "acme", projectId: "editor"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    const delegatedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://host.local/api/docsync-token") {
            const payload = JSON.parse(String(init?.body ?? "{}")) as {roomId: string; actor: string};
            return fetch(`${bound.url}/v1/rooms/${encodeURIComponent(payload.roomId)}/authorize`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: "Bearer sk_live_headless"},
                body: JSON.stringify({actor: payload.actor, roles: ["read", "write"]}),
            });
        }
        return fetch(input, init);
    };

    const ai = createDocSyncAiClient({
        serverUrl: bound.url,
        roomId: "tiptap-doc-1",
        actor: "alice",
        authEndpoint: "https://host.local/api/docsync-token",
        fetchImpl: delegatedFetch,
    });

    try {
        const lease = await ai.acquireLease("sec-hero", {intent: "polishing hero", ttlSec: 30});
        assert.equal(lease.sectionId, "sec-hero");
        assert.equal((await ai.listLeases()).length, 1);

        const asked = await ai.askAi("Rewrite hero headline", {originalText: "Old hero"});
        assert.equal(asked.proposal.status, "pending");

        const accepted = await ai.acceptProposal(asked.proposal.id, "Looks good");
        assert.equal(accepted.status, "accepted");

        const reverted = await ai.revertProposal(asked.proposal.id, "Undo");
        assert.equal(reverted.proposal.status, "reverted");
        assert.equal(reverted.revertPatch.restoreText, "Old hero");

        const ver = await ai.createVersion("Saved TipTap doc", "Before release");
        const restored = await ai.restoreVersion(ver.id);
        assert.equal(restored.restoredText, "Saved TipTap doc");

        const runsSummary = await ai.listRuns();
        assert.equal(runsSummary.runs.length, 1);
        const cancelled = await ai.cancelRun(runsSummary.runs[0].id);
        assert.equal(cancelled.status, "cancelled");

        assert.equal(await ai.releaseLease(lease.id), true);
    } finally {
        await app.close();
    }
});

test("DocSyncCanvasController syncs graphic CRDT sticky notes, moves, and AI brainstorm ideas across two peers", async () => {
    const app = await createCloudServer({});
    const bound = await app.listen(0, "127.0.0.1");
    const alice = new DocSyncCanvasController({serverUrl: bound.url, roomId: "canvas-arch-1", actor: "alice"});
    const bob = new DocSyncCanvasController({serverUrl: bound.url, roomId: "canvas-arch-1", actor: "bob"});
    try {
        await alice.connect();
        await bob.connect();
        await waitFor(() => app.handler.connectionCount === 2);

        const id = alice.addShape("rectangle", "Realtime Gateway", {x: 60, y: 40, color: "#fef08a"});
        assert.notEqual(id, null);
        await waitFor(() => bob.getState().shapes.length === 1);
        assert.equal(bob.getState().shapes[0].name, "Realtime Gateway");

        bob.moveShape(bob.getState().shapes[0].index, 240, 120);
        await waitFor(() => alice.getState().shapes[0]?.x === 240 && alice.getState().shapes[0]?.y === 120);

        const aiIds = await alice.askAi("Add multi-agent reviewer pipeline nodes");
        assert.ok(aiIds.length >= 1);
        await waitFor(() => bob.getState().shapes.length === 1 + aiIds.length);
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("DocSyncSheetController syncs SparseSheet cells, live formulas (=SUM, =B2+C2), and AI forecast fill across peers", async () => {
    const app = await createCloudServer({});
    const bound = await app.listen(0, "127.0.0.1");
    const alice = new DocSyncSheetController({serverUrl: bound.url, roomId: "sheet-q4-1", actor: "alice", rows: 7, cols: 4});
    const bob = new DocSyncSheetController({serverUrl: bound.url, roomId: "sheet-q4-1", actor: "bob", rows: 7, cols: 4});
    try {
        await alice.connect();
        await bob.connect();
        await waitFor(() => app.handler.connectionCount === 2);

        const filled = await alice.askAi("Fill Q1-Q3 SaaS revenue forecast");
        assert.ok(filled >= 12);
        await waitFor(() => bob.getCellDisplay(4, 3) === "76900");
        assert.equal(bob.getCellDisplay(1, 3), "15400");
        assert.equal(bob.getCellDisplay(4, 1), "57500");

        // Bob updates Q1 MRR and Alice sees the recomputed SUM immediately
        bob.setCell(1, 1, "20000");
        await waitFor(() => alice.getCellDisplay(1, 3) === "23400");
        assert.equal(alice.getCellDisplay(4, 3), "84900");

        // Direct formula evaluation guardrails
        assert.equal(evaluateSheetFormula("=10/0", () => ""), "#DIV/0!");
    } finally {
        alice.disconnect();
        bob.disconnect();
        await app.close();
    }
});

test("Cloud server serves standalone single-file CDN bundle (/cdn/v1/doc-sync-widget.js) and SaaS Landing page (/landing)", async () => {
    const app = await createCloudServer({});
    const bound = await app.listen(0, "127.0.0.1");
    try {
        const cdnRes = await fetch(`${bound.url}/cdn/v1/doc-sync-widget.js`);
        assert.equal(cdnRes.status, 200);
        assert.match(cdnRes.headers.get("content-type") ?? "", /application\/javascript/);
        assert.equal(cdnRes.headers.get("access-control-allow-origin"), "*");
        const js = await cdnRes.text();
        assert.ok(js.length > 10_000, "CDN bundle should be non-trivial minified ESM");
        assert.equal(js.includes("doc-sync-editor"), true);
        assert.equal(js.includes("doc-sync-canvas"), true);
        assert.equal(js.includes("doc-sync-sheet"), true);

        const landingRes = await fetch(`${bound.url}/landing`);
        assert.equal(landingRes.status, 200);
        const html = await landingRes.text();
        assert.equal(html.includes("/cdn/v1/doc-sync-widget.js"), true);
        assert.equal(html.includes("DocSync Cloud"), true);

        const playgroundRes = await fetch(`${bound.url}/`);
        assert.equal(playgroundRes.status, 200);
        const playgroundHtml = await playgroundRes.text();
        assert.equal(playgroundHtml.includes("client.subscribe("), true);
        assert.equal(playgroundHtml.includes('client.on("change"'), false);
    } finally {
        await app.close();
    }
});

test("DocSyncAiClient and isTokenExpiringSoon automatically refresh expired Room JWTs and filter reverted proposals", async () => {
    const app = await createCloudServer({
        jwtSecret: "jwt-refresh-test-secret",
        apiKeys: [{key: "sk_live_refresh", tenantId: "acme", projectId: "refresh-proj"}],
    });
    const bound = await app.listen(0, "127.0.0.1");

    let authCalls = 0;
    const shortLivedToken = [
        btoa(JSON.stringify({alg: "HS256", typ: "JWT"})).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
        btoa(JSON.stringify({sub: "alice", exp: Math.floor(Date.now() / 1000) + 5})).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
        "forged-or-expiring",
    ].join(".");

    const delegatedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://host.local/api/docsync-token") {
            authCalls += 1;
            if (authCalls === 1) {
                return new Response(JSON.stringify({token: shortLivedToken}), {
                    status: 200,
                    headers: {"content-type": "application/json"},
                });
            }
            const payload = JSON.parse(String(init?.body ?? "{}")) as {roomId: string; actor: string};
            return fetch(`${bound.url}/v1/rooms/${encodeURIComponent(payload.roomId)}/authorize`, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: "Bearer sk_live_refresh"},
                body: JSON.stringify({actor: payload.actor, roles: ["read", "write"]}),
            });
        }
        return fetch(input, init);
    };

    const ai = createDocSyncAiClient({
        serverUrl: bound.url,
        roomId: "jwt-refresh-room",
        actor: "alice",
        authEndpoint: "https://host.local/api/docsync-token",
        fetchImpl: delegatedFetch,
    });

    try {
        // First resolve gets the expiring (<30s left) token; next API call detects expiry and refreshes automatically!
        await ai.resolveToken();
        assert.equal(authCalls, 1);

        const asked = await ai.askAi("Draft intro", {originalText: "v1"});
        assert.equal(authCalls, 2);
        await ai.acceptProposal(asked.proposal.id, "Approve");
        await ai.revertProposal(asked.proposal.id, "Revert");

        // Fresh 900s token is reused without extra authEndpoint calls
        const revertedList = await ai.listProposals("reverted");
        assert.equal(authCalls, 2);
        assert.equal(revertedList.length, 1);
        assert.equal(revertedList[0].status, "reverted");

        const pendingList = await ai.listProposals("pending");
        assert.equal(pendingList.length, 0);
    } finally {
        await app.close();
    }
});
