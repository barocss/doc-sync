import assert from "node:assert/strict";
import {test} from "node:test";
import {Doc} from "../src/crdt/doc.ts";
import type {Schema} from "../src/crdt/schema.ts";
import {DocHub} from "../src/server/hub.ts";
import {DurableHubStore, MemoryStorageAdapter} from "../src/server/storage.ts";
import type {DurableHubRecord} from "../src/server/staged.ts";
import type {Change} from "../src/sync/protocol.ts";

const SCHEMA: Schema = {
    root: "document",
    marks: ["bold"],
    nodes: {
        document: {shape: "flow", children: ["paragraph"], default: "paragraph"},
        paragraph: {shape: "text"},
    },
};

function makeInsert(doc: Doc, text: string, at: [number, number], seq: number): Change {
    const {ops} = doc.edit([{op: "insert", at, content: text}]);
    return {actor: doc.actor, seq, ops};
}

test("DocHub.checkpoint, fromCheckpoint, and truncateLog preserve epoch, snapshots, and idempotency", () => {
    const hub = new DocHub({schema: SCHEMA, generation: "gen-1"});
    const a = new Doc("A", SCHEMA);
    const c1 = makeInsert(a, "hello", [0, 0], 1);
    const c2 = makeInsert(a, " world", [0, 5], 2);
    const c3 = makeInsert(a, "!", [0, 11], 3);

    assert.equal(hub.submit(c1)?.serverSeq, 1);
    assert.equal(hub.submit(c2)?.serverSeq, 2);

    const cp = hub.checkpoint();
    assert.equal(cp.format, "doc-sync-hub-checkpoint-v1");
    assert.equal(cp.epoch, hub.epoch);
    assert.equal(cp.serverSeq, 2);

    // Truncate log prefix up to serverSeq=2, then append c3
    const truncated = hub.truncateLog(2);
    assert.deepEqual(truncated, {baseSeq: 2, truncated: 2});
    assert.equal(hub.log.length, 0);
    assert.equal(hub.logBaseSeq, 2);
    assert.equal(hub.serverSeq, 2);
    assert.equal(hub.submit(c3)?.serverSeq, 3);
    assert.equal(hub.log.length, 1);

    // Client with since < logBaseSeq gets a full snapshot on hello()
    const laggingHello = hub.hello(1, hub.epoch);
    assert.equal(laggingHello.type, "hello");
    assert.ok(laggingHello.snapshot !== null);
    assert.equal(laggingHello.serverSeq, 3);

    // Client with since >= logBaseSeq and same epoch gets delta only (no snapshot)
    const caughtUpHello = hub.hello(2, hub.epoch);
    assert.equal(caughtUpHello.type, "hello");
    assert.equal(caughtUpHello.snapshot, null);
    assert.equal(hub.since(2).length, 1);
    assert.equal(hub.since(2)[0].serverSeq, 3);

    // Exact duplicate of truncated c1 is still idempotent; conflicting payload throws
    assert.equal(hub.submit(c1), null);
    assert.deepEqual(hub.findChangeReceipt("gen-1", c1), {status: "accepted", generation: "gen-1", serverSeq: 1});
    assert.throws(() => hub.submit({...c1, ops: c2.ops}), /change_conflict/);

    // Restore from checkpoint preserves epoch and exact document state
    const restored = DocHub.fromCheckpoint(cp, {schema: SCHEMA});
    assert.equal(restored.epoch, hub.epoch);
    assert.equal(restored.serverSeq, 2);
    assert.equal(restored.logBaseSeq, 2);
    assert.equal(restored.submit(c1), null);
    assert.equal(restored.submit(c3)?.serverSeq, 3);
    assert.deepEqual(restored.doc.toJSON(), hub.doc.toJSON());
});

test("DurableHubStore compacts automatically and preserves epoch across simulated restart", async () => {
    const adapter = new MemoryStorageAdapter();
    const store1 = new DurableHubStore(adapter, {compactEvery: 3});
    const hub1 = await store1.open("doc-1", {schema: SCHEMA});
    const initialEpoch = hub1.epoch;
    const a = new Doc("A", SCHEMA);

    const c1 = makeInsert(a, "one", [0, 0], 1);
    const c2 = makeInsert(a, " two", [0, 3], 2);
    const c3 = makeInsert(a, " three", [0, 7], 3);
    const c4 = makeInsert(a, " four", [0, 13], 4);

    await store1.mutate("doc-1", h => h.submit(c1));
    await store1.mutate("doc-1", h => h.submit(c2));
    assert.equal(adapter.tailLength("doc-1"), 2);
    assert.equal(hub1.logBaseSeq, 0);

    // 3rd mutation triggers automatic checkpoint + log truncation
    await store1.mutate("doc-1", h => h.submit(c3));
    assert.equal(adapter.tailLength("doc-1"), 0);
    assert.equal(hub1.logBaseSeq, 3);
    assert.equal(hub1.serverSeq, 3);

    // 4th mutation stays in the tail log after checkpoint
    await store1.mutate("doc-1", h => h.submit(c4));
    assert.equal(adapter.tailLength("doc-1"), 1);
    assert.equal(hub1.serverSeq, 4);

    // Simulate process restart with a brand-new DurableHubStore over the same adapter
    const store2 = new DurableHubStore(adapter, {compactEvery: 3});
    const hub2 = await store2.open("doc-1", {schema: SCHEMA});

    assert.equal(hub2.epoch, initialEpoch);
    assert.equal(hub2.serverSeq, 4);
    assert.equal(hub2.logBaseSeq, 3);
    assert.deepEqual(hub2.doc.toJSON(), hub1.doc.toJSON());

    // Client that was at serverSeq=3 with same epoch can resume via delta without epoch error
    const resumeHello = hub2.hello(3, initialEpoch);
    assert.equal(resumeHello.type, "hello");
    assert.equal(resumeHello.snapshot, null);
    assert.equal(hub2.since(3).length, 1);

    // Client that was at serverSeq=1 falls back to snapshot because logBaseSeq=3
    const oldHello = hub2.hello(1, initialEpoch);
    assert.equal(oldHello.type, "hello");
    assert.ok(oldHello.snapshot !== null);
});

test("DurableHubStore leaves in-memory hub untouched when StorageAdapter.append fails", async () => {
    const base = new MemoryStorageAdapter();
    let failNextAppend = false;
    const flakyAdapter = {
        load: (docId: string) => base.load(docId),
        saveCheckpoint: (docId: string, cp: Parameters<MemoryStorageAdapter["saveCheckpoint"]>[1], retained?: DurableHubRecord[]) =>
            base.saveCheckpoint(docId, cp, retained),
        async append(docId: string, record: DurableHubRecord): Promise<void> {
            if (failNextAppend) {
                failNextAppend = false;
                throw new Error("disk_full");
            }
            return base.append(docId, record);
        },
    };

    const store = new DurableHubStore(flakyAdapter, {compactEvery: 10});
    const hub = await store.open("doc-err", {schema: SCHEMA});
    const a = new Doc("A", SCHEMA);
    const c1 = makeInsert(a, "safe", [0, 0], 1);

    failNextAppend = true;
    await assert.rejects(() => store.mutate("doc-err", h => h.submit(c1)), /disk_full/);
    assert.equal(hub.serverSeq, 0);

    // Exact retry succeeds once storage recovers
    const env = await store.mutate("doc-err", h => h.submit(c1));
    assert.equal(env?.serverSeq, 1);
    assert.equal(hub.serverSeq, 1);
});
