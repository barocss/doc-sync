import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {test} from "node:test";
import {
    BINARY_WIRE_CAPABILITY,
    BinaryCodecError,
    Client,
    Doc,
    commands as cmd,
    createAnnotation,
    decodeBinaryOps,
    decodeBinarySnapshot,
    encodeBinaryOps,
    inspectBinaryFrame,
    isBinaryFrame,
} from "../src/index.ts";
import type {Op} from "../src/index.ts";
import {DurableHubStore, MemoryStorageAdapter, WsRoomHandler} from "../src/server/index.ts";
import {SOCKET_READY_STATE, WebSocketTransport} from "../src/sync/index.ts";
import type {MessageSocket} from "../src/sync/index.ts";
import {DEMO_SCHEMA} from "../../../fixtures/demo-schema.ts";

function createDualSocketPair(): {
    client: MessageSocket;
    server: MessageSocket;
    clientBinaryCount: () => number;
    serverBinaryCount: () => number;
    clientStringCount: () => number;
    serverStringCount: () => number;
} {
    let state: number = SOCKET_READY_STATE.OPEN;
    let clientBin = 0;
    let serverBin = 0;
    let clientStr = 0;
    let serverStr = 0;

    const client: MessageSocket = {
        get readyState() { return state; },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            clientStr += 1;
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) server.onmessage?.({data}); });
        },
        sendBinary(data: Uint8Array) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            clientBin += 1;
            const cloned = data.slice();
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) server.onmessage?.({data: cloned}); });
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
            serverStr += 1;
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) client.onmessage?.({data}); });
        },
        sendBinary(data: Uint8Array) {
            if (state !== SOCKET_READY_STATE.OPEN) throw new Error("closed");
            serverBin += 1;
            const cloned = data.slice();
            queueMicrotask(() => { if (state === SOCKET_READY_STATE.OPEN) client.onmessage?.({data: cloned}); });
        },
        close(code = 1000, reason = "") {
            if (state === SOCKET_READY_STATE.CLOSED) return;
            state = SOCKET_READY_STATE.CLOSED;
            queueMicrotask(() => { server.onclose?.({code, reason}); client.onclose?.({code, reason}); });
        },
    };
    return {
        client,
        server,
        clientBinaryCount: () => clientBin,
        serverBinaryCount: () => serverBin,
        clientStringCount: () => clientStr,
        serverStringCount: () => serverStr,
    };
}

test("O(1) LineLayoutCache and incremental split/merge blockCache preserve exact block invariants under Doc.verifyBlocks", () => {
    Doc.verifyBlocks = true;
    try {
        const doc = new Doc("A", DEMO_SCHEMA, {runCompression: true});

        // 1. Copy-on-write immutability of doc.blocks() snapshot references
        doc.edit([{op: "insert", at: [0, 0], content: "First paragraph"}]);
        const externalBlocksBefore = doc.blocks();
        assert.equal(externalBlocksBefore.length, 1);

        // Split, type, merge, and type again — externalBlocksBefore must not mutate!
        doc.edit([{op: "split", at: [0, 5]}]);
        assert.equal(externalBlocksBefore.length, 1, "Previously returned blocks() array must remain immutable");
        assert.equal((externalBlocksBefore[0] as {text: string}).text, "First paragraph");

        doc.edit([{op: "insert", at: [1, 0], content: " [inserted]"}]);
        doc.edit([{op: "merge", at: [1]}]);
        assert.equal((doc.blocks()[0] as {text: string}).text, "First [inserted] paragraph");

        // 2. Virtual trailing text block after a divider/table flipping empty <-> non-empty <-> empty
        doc.edit([{op: "insert", at: [1], content: [{type: "divider"}]}]);
        assert.equal(doc.toJSON().children?.length, 2, "Empty trailing virtual block is hidden in model");
        const dividerMarker = doc.blocks()[1].marker;

        // Direct text op anchored on dividerMarker populates the virtual block without creating a paragraph marker
        const vId = doc.clock.nextSpan("After divider".length);
        doc.apply({t: "text", id: vId, origin: dividerMarker.id, text: "After divider"});
        const b2 = doc.blocks()[2];
        assert.equal(b2?.kind === "text" && b2.virtual, true);
        assert.equal(doc.toJSON().children?.length, 3, "Non-empty virtual block becomes visible in LineLayoutCache");
        assert.equal((doc.toJSON().children?.[2]?.runs?.[0] as {text: string}).text, "After divider");

        // Deleting all characters in that virtual block hides it from LineLayoutCache again!
        doc.edit([{op: "delete", at: [2, 0], count: "After divider".length}]);
        assert.equal(doc.toJSON().children?.length, 2, "Emptied virtual block disappears from LineLayoutCache again");

        // 3. Batch deletion of head block (batch.vacant active mid-batch) + list group folding
        doc.edit([
            {op: "delete", at: [0], count: 1},
            {
                op: "insert",
                at: [0],
                content: [
                    {
                        type: "list",
                        attrs: {kind: "bullet"},
                        children: [
                            {type: "list-item", runs: [{text: "Item 1", marks: {}}]},
                            {type: "list-item", runs: [{text: "Item 2", marks: {}}]},
                        ],
                    },
                    {type: "heading2", runs: [{text: "Section", marks: {}}]},
                ],
            },
        ]);
        // Typing inside grouped list item [0, 1, 6] uses cached grouped LineLayout
        doc.edit([{op: "insert", at: [0, 1, 6], content: " updated"}]);
        assert.equal(
            (doc.toJSON().children?.[0]?.children?.[1]?.runs?.[0] as {text: string}).text,
            "Item 2 updated",
        );

        // 4. Block move promotes document into usesProjection and bypasses plain layout cache cleanly
        doc.edit([{op: "move", from: [1], at: [0]}]);
        assert.equal(doc.toJSON().children?.[0]?.type, "heading2");
    } finally {
        Doc.verifyBlocks = false;
    }
});

test("O(1) LineLayoutCache scales at constant speed across 5,000 paragraphs", () => {
    const PARAGRAPHS = 5_000;
    const seedParagraphs = Array.from({length: PARAGRAPHS}, (_, i) => ({
        type: "paragraph",
        runs: [{text: `문단 ${i} 초기 텍스트 payload `, marks: {}}],
    }));

    const doc = new Doc("scaleA", DEMO_SCHEMA, {runCompression: true});
    doc.edit([
        {op: "delete", at: [0], count: 1},
        {op: "insert", at: [0], content: seedParagraphs},
    ]);

    const mid = Math.floor(PARAGRAPHS / 2);
    // Warm layout cache once
    doc.edit([{op: "insert", at: [mid, 5], content: "X"}]);

    const t0 = performance.now();
    for (let k = 0; k < 1_000; k += 1) {
        doc.edit([{op: "insert", at: [mid, 6 + k], content: "가"}]);
    }
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 80, `Expected 1,000 keystrokes in a 5,000-paragraph doc to take < 80ms, took ${elapsedMs.toFixed(2)}ms`);
    assert.equal(doc.toJSON().children?.length, PARAGRAPHS);
});

test("DSB1 binary wire and snapshot codecs round-trip all 6 Op kinds, rich snapshots, RLE spans, and reject malformed frames", () => {
    const doc = new Doc("A", DEMO_SCHEMA, {runCompression: true});
    const collectedOps: Op[] = [];

    const push = (ops: Op[]) => {
        collectedOps.push(...ops);
        const binDefault = encodeBinaryOps(ops, {defaultActor: "A"});
        const binStandalone = encodeBinaryOps(ops);
        assert.equal(isBinaryFrame(binDefault), true);
        assert.equal(inspectBinaryFrame(binDefault).kind, "ops");
        assert.deepEqual(decodeBinaryOps(binDefault, {defaultActor: "A"}), ops);
        assert.deepEqual(decodeBinaryOps(binStandalone), ops);
    };

    // Exercise text (plain + marks), node (split + table + divider), set, del, undel (undo), move, and annotations
    push(doc.edit([{op: "insert", at: [0, 0], content: "Hello 한글 😀 binary codec world!"}]).ops);
    push(doc.edit([{op: "update", at: [0, 6], length: 2, attrs: {bold: true}}]).ops);
    push(doc.edit([{op: "update", at: [0, 0], length: 5, attrs: {italic: true, underline: true}}]).ops);
    push(doc.edit([{op: "split", at: [0, 11]}]).ops);
    const delBatch = doc.edit([{op: "delete", at: [0, 0], count: 5}]).ops;
    push(delBatch);

    // Explicit undel op round-trip
    const delOp = delBatch[0] as Extract<Op, {t: "del"}>;
    const undelOp: Op = {t: "undel", at: doc.clock.next(), cancels: [delOp.at], ids: delOp.ids};
    doc.apply(undelOp);
    push([undelOp]);

    // Move op round-trip + annotation + table
    push(
        doc.edit([
            {
                op: "insert",
                at: [2],
                content: [
                    {
                        type: "table",
                        children: [
                            {
                                type: "table-row",
                                children: [
                                    {
                                        type: "table-cell",
                                        attrs: {backgroundColor: "#f0f9ff"},
                                        children: [{type: "table-cell-body", children: [{type: "paragraph", runs: [{text: "C1", marks: {}}]}]}],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ]).ops,
    );
    push(doc.edit([{op: "move", from: [1], at: [0]}]).ops);
    push(createAnnotation(doc, {anchor: [1, 0], focus: [1, 5]}, {note: "binary-ann"}).ops);

    // Replicate entire binary op stream onto a fresh Doc and verify identical JSON + annotations
    const replica = new Doc("B", DEMO_SCHEMA, {runCompression: true});
    const allBin = encodeBinaryOps(collectedOps, {defaultActor: "A"});
    for (const op of decodeBinaryOps(allBin, {defaultActor: "A"})) replica.apply(op);
    assert.deepEqual(replica.toJSON(), doc.toJSON());

    // Binary Snapshot round-trip (doc.toBinary / Doc.fromBinary)
    const snapBin = doc.toBinary();
    assert.equal(isBinaryFrame(snapBin), true);
    assert.equal(inspectBinaryFrame(snapBin).kind, "snapshot");
    assert.deepEqual(decodeBinarySnapshot(snapBin), doc.snapshot());
    const restored = Doc.fromBinary("C", snapBin, DEMO_SCHEMA, {runCompression: true});
    assert.deepEqual(restored.toJSON(), doc.toJSON());

    // 50,000-character range delete compresses via TicketSpan RLE from ~1.5MB JSON to < 48 bytes
    const bulk = new Doc("bulkA", DEMO_SCHEMA, {runCompression: true});
    bulk.edit([{op: "insert", at: [0, 0], content: "x".repeat(50_000)}]);
    const bulkDelOps = bulk.edit([{op: "delete", at: [0, 0], count: 50_000}]).ops;
    const bulkDelBin = encodeBinaryOps(bulkDelOps, {defaultActor: "bulkA"});
    assert.ok(bulkDelBin.byteLength < 48, `Expected 50k delete RLE binary < 48B, got ${bulkDelBin.byteLength}B`);
    assert.deepEqual(decodeBinaryOps(bulkDelBin, {defaultActor: "bulkA"}), bulkDelOps);

    // OOM defense: maxExpandedTickets blocks expansion bombs before allocating 50,000 tickets
    assert.throws(
        () => decodeBinaryOps(bulkDelBin, {defaultActor: "bulkA", maxExpandedTickets: 1_000}),
        (err: unknown) => err instanceof BinaryCodecError && /maxExpandedTickets/.test(err.message),
    );
    // Truncated & wrong-magic buffers throw BinaryCodecError
    assert.throws(() => decodeBinaryOps(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x01])), BinaryCodecError);
    assert.throws(() => decodeBinarySnapshot(snapBin.subarray(0, 10)), BinaryCodecError);
});

test("WebSocketTransport and WsRoomHandler auto-negotiate binary-v1 alongside JSON peers and handle 50k range deletes under 512KiB limit", async () => {
    const store = new DurableHubStore(new MemoryStorageAdapter());
    const handler = new WsRoomHandler({
        store,
        maxFrameBytes: 512 * 1024, // default 512 KiB limit that rejects 1.5MB JSON 50k range deletes!
        hubOptions: () => ({schema: DEMO_SCHEMA, runCompression: true}),
    });

    const pairBin = createDualSocketPair();
    const transportBin = new WebSocketTransport({
        docId: "mixed-binary-room",
        actor: "binPeer",
        wireFormat: "binary",
        reconnect: false,
        createSocket: () => {
            handler.attach(pairBin.server);
            return pairBin.client;
        },
    });
    const binClient = new Client({
        schema: DEMO_SCHEMA,
        actor: "binPeer",
        runCompression: true,
        transport: transportBin,
    });

    const pairJson = createDualSocketPair();
    const transportJson = new WebSocketTransport({
        docId: "mixed-binary-room",
        actor: "jsonPeer",
        wireFormat: "json",
        reconnect: false,
        createSocket: () => {
            handler.attach(pairJson.server);
            return pairJson.client;
        },
    });
    const jsonClient = new Client({
        schema: DEMO_SCHEMA,
        actor: "jsonPeer",
        runCompression: true,
        transport: transportJson,
    });

    binClient.connect();
    jsonClient.connect();
    await new Promise(r => setTimeout(r, 35));

    assert.equal(transportBin.binaryActive, true, `Expected ${BINARY_WIRE_CAPABILITY} to negotiate on binPeer`);
    assert.equal(transportJson.binaryActive, false, "Expected jsonPeer to remain on JSON frames");
    assert.ok(pairBin.serverBinaryCount() >= 1, "hello frame delivered in DSB1 binary to binPeer");
    assert.equal(pairJson.serverBinaryCount(), 0, "Zero binary frames sent to jsonPeer");

    // 1. Insert 50,000 characters from binPeer, then delete 49,990 characters in ONE range delete!
    // In JSON, deleting 49,990 chars produces ~1.5 MB (> 512 KiB maxFrameBytes -> 413 error).
    // Over negotiated binary-v1, TicketSpan RLE shrinks the change frame to < 80 bytes!
    binClient.edit([{op: "insert", at: [0, 0], content: "가".repeat(50_000)}]);
    await new Promise(r => setTimeout(r, 35));
    assert.equal((jsonClient.model().children?.[0]?.runs?.[0] as {text: string}).text.length, 50_000);

    // Connect a third binary peer mid-session so `hello` carries the 50,000-char snapshot over DSB1 binary!
    const pairLate = createDualSocketPair();
    const lateClient = new Client({
        schema: DEMO_SCHEMA,
        actor: "lateBinPeer",
        runCompression: true,
        transport: new WebSocketTransport({
            docId: "mixed-binary-room",
            actor: "lateBinPeer",
            wireFormat: "binary",
            reconnect: false,
            createSocket: () => {
                handler.attach(pairLate.server);
                return pairLate.client;
            },
        }),
    });
    lateClient.connect();
    await new Promise(r => setTimeout(r, 35));
    assert.deepEqual(lateClient.model(), binClient.model());

    // Execute the 49,990-char range delete over binary-v1 (inbound binary frame to WsRoomHandler!)
    binClient.edit([{op: "delete", at: [0, 5], count: 49_990}]);
    await new Promise(r => setTimeout(r, 40));

    assert.ok(pairBin.clientBinaryCount() >= 2, "Outbound change frames sent in DSB1 binary");
    assert.equal((binClient.model().children?.[0]?.runs?.[0] as {text: string}).text, "가가가가가가가가가가");
    assert.deepEqual(lateClient.model(), binClient.model());

    binClient.clearHistory();
    jsonClient.clearHistory();
    lateClient.clearHistory();
    binClient.disconnect();
    jsonClient.disconnect();
    lateClient.disconnect();
    binClient.dispose();
    jsonClient.dispose();
    lateClient.dispose();
});
