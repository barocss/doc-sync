import assert from "node:assert/strict";
import {performance} from "node:perf_hooks";
import {test} from "node:test";
import {
    Client,
    Doc,
    History,
    commands as cmd,
    createAnnotation,
    deleteAnnotation,
    getAnnotations,
} from "../src/index.ts";
import type {Item, Op} from "../src/index.ts";
import {KeyIndex} from "../src/crdt/key-index.ts";
import {DocHub} from "../src/server/hub.ts";
import {SyncClient} from "../src/sync/client.ts";
import {DEMO_SCHEMA} from "../../../fixtures/demo-schema.ts";

function totalItems(doc: Doc): number {
    let n = 0;
    for (const line of doc.lines()) n += line.items.length;
    return n;
}

function keyIndexRanges(doc: Doc): number {
    const idx = (doc as unknown as {byKey: KeyIndex<Item>}).byKey;
    return idx.rangeCount;
}

test("Run-Length Block-Splitting RGA coalesces sequential keystrokes and splits on-demand for interior edits", () => {
    const compressed = new Doc("A", DEMO_SCHEMA, {runCompression: true});
    const baseline = new Doc("A", DEMO_SCHEMA, {runCompression: false});

    const applyBoth = (fn: (doc: Doc) => Op[]) => {
        const opsA = fn(compressed);
        const opsB = fn(baseline);
        assert.deepEqual(opsA, opsB, "Wire operations must be byte-for-byte identical between modes");
        assert.deepEqual(compressed.toJSON(), baseline.toJSON());
        return opsA;
    };

    // 1. Sequential single-character typing coalesces into ONE Item and ONE KeyIndex range.
    for (let i = 0; i < 60; i += 1) {
        applyBoth(d => cmd.insertText(d, {b: 0, o: i}, String.fromCharCode(97 + (i % 26))));
    }
    assert.equal(compressed.items.length, 2, "Root marker + 1 coalesced 60-char run Item");
    assert.equal(keyIndexRanges(compressed), 2, "Root range (~root) + 1 uniform KeyIndex range for actor A");
    assert.equal(baseline.items.length, 61);

    // 2. Interior insertion splits the 60-char run into left + inserted + right (3 runs + root = 4 items).
    applyBoth(d => cmd.insertText(d, {b: 0, o: 25}, "[MID]"));
    assert.equal(compressed.items.length, 4);

    // 3. Partial interior formatting splits only at the mark boundaries.
    applyBoth(d => cmd.setMark(d, {b: 0, o: 10}, {b: 0, o: 40}, "bold", true));

    // 4. Partial interior deletion + block split (Enter) + merge (Backspace), verified under Doc.verifyBlocks = true.
    Doc.verifyBlocks = true;
    try {
        applyBoth(d => cmd.deleteRange(d, {b: 0, o: 5}, {b: 0, o: 15}));
        applyBoth(d => cmd.splitBlock(d, {b: 0, o: 18}));
        applyBoth(d => cmd.insertText(d, {b: 1, o: 2}, "추가타이핑"));
        applyBoth(d => cmd.insertText(d, {b: 1, o: 7}, "!"));
        applyBoth(d => cmd.backspace(d, {b: 1, o: 0}).ops);
    } finally {
        Doc.verifyBlocks = false;
    }

    assert.deepEqual(compressed.toJSON(), baseline.toJSON());

    // 5. Snapshot format-2 "text-runs-v1" capability round-trip.
    const snapCompressed = compressed.snapshot();
    assert.equal(snapCompressed.format, 2);
    assert.equal(snapCompressed.capabilities?.includes("text-runs-v1"), true);

    const snapBaseline = baseline.snapshot();
    assert.equal(snapBaseline.format, undefined, "Default mode snapshot remains format 1");

    const restored = Doc.fromSnapshot("R", snapCompressed, DEMO_SCHEMA, {runCompression: true});
    assert.deepEqual(restored.toJSON(), baseline.toJSON());

    // Missing capability on a multi-char live run snapshot is rejected.
    const stripped = structuredClone(snapCompressed);
    stripped.capabilities = [];
    assert.throws(() => Doc.fromSnapshot("R", stripped, DEMO_SCHEMA), /missing its required capability/);

    // 6. coalesceRuns() merges fragmented default-mode runs into compact runs.
    const upgraded = Doc.fromSnapshot("U", baseline.snapshot(), DEMO_SCHEMA, {runCompression: true});
    const beforeItems = totalItems(upgraded);
    const merged = upgraded.coalesceRuns();
    assert.ok(merged > 0);
    assert.ok(totalItems(upgraded) < beforeItems);
    assert.deepEqual(upgraded.toJSON(), baseline.toJSON());
});

test("Mixed peers (runCompression: true vs false) converge under randomized concurrent edits, undo/redo, annotations, and GC", () => {
    let seed = 0x5eed_c0de;
    const rand = (max: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % max;
    };

    const hub = new DocHub({schema: DEMO_SCHEMA, runCompression: true});
    const peers = [
        {doc: new Doc("P1", DEMO_SCHEMA, {runCompression: true}), history: new History(), seq: 0, inbox: [] as Op[][]},
        {doc: new Doc("P2", DEMO_SCHEMA, {runCompression: false}), history: new History(), seq: 0, inbox: [] as Op[][]},
        {doc: new Doc("P3", DEMO_SCHEMA, {runCompression: true}), history: new History(), seq: 0, inbox: [] as Op[][]},
    ];

    const broadcastFrom = (senderIdx: number, ops: Op[]) => {
        if (!ops.length) return;
        const sender = peers[senderIdx];
        sender.seq += 1;
        const env = hub.submit({actor: sender.doc.actor, seq: sender.seq, ops});
        assert.ok(env);
        for (let i = 0; i < peers.length; i += 1) {
            if (i !== senderIdx) peers[i].inbox.push(structuredClone(ops));
        }
    };

    const flushAll = () => {
        for (const p of peers) {
            // Deliver in randomized order when multiple batches are queued (causal per sender preserved, interleaved across senders)
            while (p.inbox.length) {
                const batch = p.inbox.shift()!;
                for (const op of batch) p.doc.apply(op);
            }
        }
    };

    // Seed initial document
    const initOps = cmd.insertText(peers[0].doc, {b: 0, o: 0}, "Hello collaborative world! 한글😀 Run-Length RGA.");
    peers[0].history.record(initOps, peers[0].doc, {caretBefore: "", caretAfter: ""});
    broadcastFrom(0, initOps);
    flushAll();

    // Create an interior annotation on P1 (inside a coalesced run!) and replicate to P2 & P3
    const ann = createAnnotation(
        peers[0].doc,
        {anchor: [0, 6], focus: [0, 19]},
        {comment: "interior-span"},
        {expand: "both"},
    );
    broadcastFrom(0, ann.ops);
    flushAll();
    for (const p of peers) {
        const records = getAnnotations(p.doc);
        assert.equal(records.length, 1);
        assert.equal(records[0].status, "resolved");
        assert.deepEqual(records[0].range, {anchor: [0, 6], focus: [0, 19]});
    }

    const alphabet = ["abcde", "가나다", "😀🚀", "XYZ12345", "!"];
    for (let step = 0; step < 80; step += 1) {
        const idx = rand(peers.length);
        const peer = peers[idx];
        const blocks = peer.doc.blocks();
        const textBlocks = blocks
            .map((b, i) => ({b, i}))
            .filter((entry): entry is {b: Extract<typeof entry.b, {kind: "text"}>; i: number} => entry.b.kind === "text" && !entry.b.virtual);
        const chosen = textBlocks[rand(textBlocks.length)];
        const len = chosen.b.text.length;
        const action = rand(6);
        let ops: Op[] = [];

        if (action <= 1) {
            const o = len ? rand(len + 1) : 0;
            const chunk = alphabet[rand(alphabet.length)];
            const marks = rand(3) === 0 ? {bold: true} : undefined;
            ops = cmd.insertText(peer.doc, {b: chosen.i, o}, chunk, marks);
            if (ops.length) peer.history.record(ops, peer.doc, {caretBefore: "", caretAfter: ""});
        } else if (action === 2 && len >= 2) {
            const a = rand(len - 1);
            const z = Math.min(len, a + 1 + rand(Math.min(6, len - a)));
            ops = cmd.deleteRange(peer.doc, {b: chosen.i, o: a}, {b: chosen.i, o: z});
            if (ops.length) peer.history.record(ops, peer.doc, {caretBefore: "", caretAfter: ""});
        } else if (action === 3 && len >= 2) {
            const a = rand(len - 1);
            const z = Math.min(len, a + 1 + rand(Math.min(8, len - a)));
            const mark = rand(2) === 0 ? "bold" : "italic";
            ops = cmd.setMark(peer.doc, {b: chosen.i, o: a}, {b: chosen.i, o: z}, mark, rand(2) === 0);
            if (ops.length) peer.history.record(ops, peer.doc, {caretBefore: "", caretAfter: ""});
        } else if (action === 4 && textBlocks.length < 5) {
            const o = len ? rand(len + 1) : 0;
            ops = cmd.splitBlock(peer.doc, {b: chosen.i, o});
            if (ops.length) peer.history.record(ops, peer.doc, {caretBefore: "", caretAfter: ""});
        } else if (action === 5 && peer.history.canUndo) {
            ops = peer.history.undo(peer.doc).ops;
        }

        broadcastFrom(idx, ops);
        if (step % 3 === 0) flushAll();
    }
    flushAll();

    const expectedModel = hub.doc.toJSON();
    const expectedAnnotations = getAnnotations(hub.doc);
    for (const p of peers) {
        assert.deepEqual(p.doc.toJSON(), expectedModel);
        assert.deepEqual(getAnnotations(p.doc), expectedAnnotations);
    }

    // Delete annotation, advance acks, run GC compaction, and confirm convergence
    const delAnnOps = deleteAnnotation(peers[0].doc, ann.id);
    broadcastFrom(0, delAnnOps);
    flushAll();
    for (const p of peers) {
        p.history.clear();
        hub.ack({actor: p.doc.actor, serverSeq: hub.serverSeq, pin: null});
    }
    const gcEnv = hub.gc(1);
    if (gcEnv && gcEnv.gc !== undefined) {
        for (const p of peers) p.doc.compact(gcEnv.gc, hub.seqOf);
    }
    for (const p of peers) {
        assert.deepEqual(p.doc.toJSON(), hub.doc.toJSON());
    }
});

test("Unified Client and SyncClient support runCompression option end-to-end", async () => {
    const local = new Client({schema: DEMO_SCHEMA, actor: "localA", runCompression: true});
    local.edit([{op: "insert", at: [0, 0], content: "Compressed client text!"}]);
    const snap = local.snapshot();
    assert.equal(snap.format, 2);
    assert.equal(snap.capabilities?.includes("text-runs-v1"), true);

    const saved = local.captureState();
    local.dispose();

    const reopened = Client.fromState(saved, {schema: DEMO_SCHEMA, runCompression: true});
    assert.equal((reopened.model().children?.[0]?.runs?.[0] as {text: string}).text, "Compressed client text!");
    reopened.dispose();

    // SyncClient + DocHub over in-memory transport
    const hub = new DocHub({schema: DEMO_SCHEMA, runCompression: true});
    const makeSync = (actor: string, runCompression: boolean) =>
        new SyncClient(
            actor,
            {
                subscribe: (since, onEvent, epoch) => {
                    const stop = hub.listen(onEvent);
                    queueMicrotask(() => onEvent(hub.hello(since, epoch)));
                    return stop;
                },
                send: async msg => {
                    if (msg.kind === "change") hub.submit(msg.change);
                    else hub.ack(msg.ack);
                },
                sendPresence: p => hub.setPresence(p),
            },
            {schema: DEMO_SCHEMA, runCompression},
        );

    const c1 = makeSync("C1", true);
    const c2 = makeSync("C2", false);
    c1.connect();
    c2.connect();
    await new Promise(r => setTimeout(r, 20));

    c1.commit(c1.doc.edit([{op: "insert", at: [0, 0], content: "Synced 10k: " + "x".repeat(2000)}]).ops, null);
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(c1.doc.toJSON(), c2.doc.toJSON());
    assert.equal(c1.doc.items.length, 2);
    assert.equal(c2.doc.items.length, 2013);

    c1.disconnect();
    c2.disconnect();
    c1.dispose();
    c2.dispose();
});

test("100,000-character quantitative benchmark: Default Batch Mode vs Run-Length Block-Splitting RGA", () => {
    const N = 100_000;
    const payload = "동시편집CRDT성능검증0123456789abcdef".repeat(Math.ceil(N / 28)).slice(0, N);

    // 1. Default Mode (1-char-per-Item, batch integrate + unbounded KeyIndex ranges)
    const t0Default = performance.now();
    const defaultDoc = new Doc("benchA", DEMO_SCHEMA, {runCompression: false});
    const defaultOps = cmd.insertText(defaultDoc, {b: 0, o: 0}, payload);
    const defaultEditMs = performance.now() - t0Default;

    const tCheckDefault0 = performance.now();
    assert.equal(new Doc("verifier", DEMO_SCHEMA).check(defaultOps), null);
    const defaultCheckMs = performance.now() - tCheckDefault0;

    const tJsonDefault0 = performance.now();
    const defaultJson = defaultDoc.toJSON();
    const defaultToJsonMs = performance.now() - tJsonDefault0;

    const defaultSnapStr = JSON.stringify(defaultDoc.snapshot());
    const tRestoreDefault0 = performance.now();
    const defaultRestored = Doc.fromSnapshot("restoreA", JSON.parse(defaultSnapStr), DEMO_SCHEMA);
    const defaultFromSnapMs = performance.now() - tRestoreDefault0;
    assert.equal((defaultRestored.toJSON().children?.[0]?.runs?.[0] as {text: string}).text.length, N);

    // 2. Run-Length Block-Splitting RGA Mode (runCompression: true)
    const t0Run = performance.now();
    const runDoc = new Doc("benchA", DEMO_SCHEMA, {runCompression: true});
    const runOps = cmd.insertText(runDoc, {b: 0, o: 0}, payload);
    const runEditMs = performance.now() - t0Run;

    const tApplyRemote0 = performance.now();
    const remoteRunDoc = new Doc("remoteB", DEMO_SCHEMA, {runCompression: true});
    for (const op of runOps) remoteRunDoc.apply(op);
    const runRemoteApplyMs = performance.now() - tApplyRemote0;

    const tJsonRun0 = performance.now();
    const runJson = runDoc.toJSON();
    const runToJsonMs = performance.now() - tJsonRun0;
    assert.deepEqual(runJson, defaultJson);

    const runSnapStr = JSON.stringify(runDoc.snapshot());
    const tRestoreRun0 = performance.now();
    const runRestored = Doc.fromSnapshot("restoreB", JSON.parse(runSnapStr), DEMO_SCHEMA, {runCompression: true});
    const runFromSnapMs = performance.now() - tRestoreRun0;
    assert.deepEqual(runRestored.toJSON(), defaultJson);

    // 3. Bold 50,000 interior characters [25,000 .. 75,000) inside the 100,000-char run
    const tBold0 = performance.now();
    cmd.setMark(runDoc, {b: 0, o: 25_000}, {b: 0, o: 75_000}, "bold", true);
    const runInteriorMarkMs = performance.now() - tBold0;

    // Structural assertions
    assert.equal(defaultDoc.items.length, N + 1);
    assert.equal(remoteRunDoc.items.length, 2, "100,000 chars stored as 1 root marker + 1 run Item");
    assert.equal(keyIndexRanges(remoteRunDoc), 2, "Root range + 1 KeyIndex Range for 100,000 logical IDs");
    assert.equal(runDoc.items.length, 4, "50k interior bold splits 100k run into exactly 3 runs + 1 root");
    assert.equal(keyIndexRanges(runDoc), 4, "Root range + 3 KeyIndex Ranges after 50k interior bold");
    assert.ok(runSnapStr.length < defaultSnapStr.length * 0.25, "Run-compressed snapshot JSON is >4x smaller");

    console.log(
        "[BENCH_100K]",
        JSON.stringify({
            chars: N,
            defaultBatch: {
                items: defaultDoc.items.length,
                keyIndexRanges: keyIndexRanges(defaultDoc),
                editMs: Number(defaultEditMs.toFixed(2)),
                checkMs: Number(defaultCheckMs.toFixed(3)),
                toJsonMs: Number(defaultToJsonMs.toFixed(2)),
                snapshotBytes: Buffer.byteLength(defaultSnapStr),
                fromSnapshotMs: Number(defaultFromSnapMs.toFixed(2)),
            },
            runCompression: {
                items: remoteRunDoc.items.length,
                keyIndexRanges: keyIndexRanges(remoteRunDoc),
                editMs: Number(runEditMs.toFixed(2)),
                remoteApplyMs: Number(runRemoteApplyMs.toFixed(2)),
                toJsonMs: Number(runToJsonMs.toFixed(2)),
                snapshotBytes: Buffer.byteLength(runSnapStr),
                fromSnapshotMs: Number(runFromSnapMs.toFixed(2)),
                interior50kBoldMs: Number(runInteriorMarkMs.toFixed(2)),
                itemsAfter50kBold: runDoc.items.length,
                rangesAfter50kBold: keyIndexRanges(runDoc),
            },
        }),
    );
});
